// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import {
	closeCollective,
	foldLedger,
	hostLedger,
	openPeerCollective,
	readLedgerSource,
} from "../../src/domains/agentives/index.js";
import {
	projectLedgerAssignments,
	projectReceiptFindings,
	renderAgentLedger,
	renderAgentLedgerSection,
} from "../../src/domains/dispatch/agent-ledger.js";
import {
	endAttemptSeat,
	followSeat,
	joinAttemptSeat,
	proposeFromSeat,
	seatAttempt,
} from "../../src/domains/dispatch/attempt-ledger.js";
import { finishRunResult, settleFinishedRun } from "../../src/domains/dispatch/run-settlement.js";
import { openRunRegistry } from "../../src/domains/dispatch/state.js";
import type { LedgerDeliverySelect } from "../../src/domains/dispatch/worker-channel/ledger-pager.js";
import { buildDynamicPromptMessages } from "../../src/domains/dispatch/worker-dynamic-prompt.js";
import type { SpawnedWorker, SpawnedWorkerResult } from "../../src/domains/dispatch/worker-spawn.js";
import type { SettledRunRecord } from "../../src/domains/telemetry/index.js";
import type { LedgerPageSource } from "../../src/lib/worker-wire/protocol.js";
import { toolPromptHintsForNames } from "../../src/tools/builtin-tool-catalog.js";
import { isolateDispatchState, makeDispatchBundle, restoreDispatchState } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { fixtureEnvelope, fixtureReceiptDraft } from "../harness/receipt.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

function projection() {
	const sealed = {
		...fixtureEnvelope("scout-1"),
		agentId: "scout",
		task: "  Locate\n the entry point  ",
		projection: {
			version: 1 as const,
			ledgerId: "board",
			readRoots: ["src/"],
			writeRoots: [],
			scopeSource: "intent" as const,
		},
	};
	const running = {
		...fixtureEnvelope("scout-2"),
		agentId: "scout",
		status: "running" as const,
		outcome: null,
	};
	const draft = fixtureReceiptDraft(sealed);
	draft.toolCalls = 7;
	draft.validationGrounding = { claimed: 2, grounded: 1, ungrounded: ["lint"], basis: "unmatched-command" };
	draft.quality.resultContract = {
		sourceId: "scout",
		validatorDigest: "a".repeat(64),
		conformance: "pass",
		quality: "pass",
	};
	draft.output = {
		state: "final",
		text: "{}",
		bytes: 2,
		truncated: false,
		structured: {
			version: 1,
			kind: "scout-report",
			data: { findings: [{ claim: "Entry", path: "src/main.ts", line: 3 }, { claim: "Uncited" }] },
		},
	};
	const receipt = finishRunResult(draft, sealed, {
		terminal: { terminalReason: draft.terminalReason ?? "completed" },
		processExitCode: sealed.exitCode,
		frameType: null,
		usage: undefined,
	}).result;
	const settlement = settleFinishedRun(receipt, {
		terminal: { terminalReason: "completed" },
		processExitCode: 0,
		frameType: null,
		usage: undefined,
	});
	const record = {
		settled: { ...settlement.facts, at: receipt.endedAt },
		result: { state: "resolved", value: settlement.result },
	} as unknown as SettledRunRecord;
	const runs = [sealed, running];
	const readRun = (run: { id: string }): SettledRunRecord | null => (run.id === sealed.id ? record : null);
	return {
		sealed,
		running,
		receipt,
		runs,
		assignments: projectLedgerAssignments(runs, readRun),
		receiptFindings: projectReceiptFindings(runs, readRun),
	};
}

test("scheduler facts precede receipt findings and oldest posts drop before findings, never assignments", () => {
	const p = projection();
	assert.equal(p.assignments[0]?.task, "Locate the entry point");
	assert.equal(p.assignments[0]?.toolCalls, 7);
	assert.equal(p.assignments[0]?.grounding, "claimed:2 grounded:1");
	assert.equal(p.assignments[1]?.toolCalls, null);
	const board = renderAgentLedger([], p);
	assert.match(board, /^Assignments:/u);
	assert.match(board, /scope undeclared/u);
	assert.match(board, /Findings \(from run record\):[\s\S]*Entry \(src\/main.ts:3\)[\s\S]*Uncited \[ungrounded lead\]/u);
	const bounded = renderAgentLedger([], { ...p, maxChars: board.indexOf("Findings") });
	assert.match(bounded, /scout-1/u);
	assert.match(bounded, /scout-2/u);
	assert.doesNotMatch(bounded, /Findings/u);
});

test("a result that already prints each run's answer repeats none of its findings, and workers are not told to claim or repost", () => {
	const p = projection();
	const post = (seq: number, claim: string) => ({
		id: `e${seq}`,
		seq,
		collective: "c1",
		author: { principal: "member" as const, member: "m1", run: p.sealed.id },
		body: { kind: "finding" as const, claim, path: "src/main.ts", line: 3 },
	});
	const board = renderAgentLedger([post(1, "Entry"), post(2, "Peer-only note")], {
		assignments: p.assignments,
		answered: p.receiptFindings,
	});
	assert.doesNotMatch(board, /Findings \(from run record\)/u);
	assert.doesNotMatch(board, /\bEntry\b|Uncited/u);
	assert.match(board, /Peer-only note/u);
	const hint = toolPromptHintsForNames(["ledger"], "worker")[0]?.hint ?? "";
	assert.doesNotMatch(hint, /Before working|After inspection/u);
	assert.match(hint, /do not repost them/u);
});

test("projection survives run-row resume and renders an empty board and worker snapshot without a claim prerequisite", async () => {
	const env = await isolatePancodeEnv("pancode-ledger-projection-");
	try {
		const p = projection();
		const ledger = openRunRegistry();
		ledger.create({ ...p.sealed, cwd: env.dir });
		await ledger.persist();
		assert.deepEqual(openRunRegistry().get(p.sealed.id)?.projection, p.sealed.projection);
		const peers = await openPeerCollective({
			ledger: "board",
			origin: "test",
			tasks: [{ title: "scout", brief: "Inspect" }],
		});
		const ref = { id: "board", collective: peers.collective, task: peers.tasks[0] ?? "" };
		assert.match(renderAgentLedgerSection("board", p) ?? "", /Assignments:/u);
		const messages = buildDynamicPromptMessages(
			{ agentId: "scout", executionRole: "explorer", task: "Inspect", ledger: ref },
			{ ledgerToolAvailable: true, ledgerAssignments: p.assignments },
		);
		const text = messages.find((message) => message.id === "dispatch-agent-ledger")?.body ?? "";
		assert.match(text, /Your assignment and scope are already on the board/u);
		assert.match(text, /Assignments:/u);
		assert.doesNotMatch(text, /post your own path claim/u);
		const report = {
			...p.receipt,
			output: { state: "final" as const, text: `Observed ${"界".repeat(1000)}`, bytes: 3009, truncated: false },
		};
		const seat = await seatAttempt(ref);
		assert.ok(seat);
		const join = {
			agent: "reviewer",
			role: "explorer",
			run: "sdk-run",
			node: "local",
			route: { target: "t", model: "m" },
			capabilities: {
				hostFacts: false,
				readBoard: false,
				propose: false,
				peerData: false,
				directive: false,
				abort: false,
			},
		};
		joinAttemptSeat(seat, join);
		endAttemptSeat(seat, report, false);
		const ended = () => foldLedger(readLedgerSource("board").entries).collectives[0]?.attempts[0]?.end;
		assert.ok((ended()?.preview?.length ?? 0) <= 1000);
		assert.match(
			renderAgentLedgerSection("board") ?? "",
			/final report[\s\S]*fleet view sdk-run[\s\S]*preview truncated/u,
		);
		// An attempt ends once; a second end, or one after the close, records nothing.
		endAttemptSeat(seat, { ...report, outcome: "failed" }, false);
		await closeCollective("board", peers.collective);
		endAttemptSeat(seat, report, false);
		assert.equal(ended()?.outcome, report.outcome);
		assert.equal(readLedgerSource("board").entries.filter((entry) => entry.body.kind === "attempt.end").length, 1);
		// A run whose output is flow-restricted ends without a preview every reader would see.
		const restricted = await openPeerCollective({
			ledger: "board-restricted",
			origin: "test",
			tasks: [{ title: "r", brief: "r" }],
		});
		const hidden = await seatAttempt({
			id: "board-restricted",
			collective: restricted.collective,
			task: restricted.tasks[0] ?? "",
		});
		assert.ok(hidden);
		joinAttemptSeat(hidden, { ...join, run: "sdk-run-2" });
		endAttemptSeat(hidden, report, true);
		const hiddenEnd = foldLedger(readLedgerSource("board-restricted").entries).collectives[0]?.attempts[0]?.end;
		assert.equal(hiddenEnd?.outcome, report.outcome);
		assert.equal(hiddenEnd?.preview, undefined);
	} finally {
		env.restore();
	}
});

test("a joined seat is handed the messages addressed to it after its join, once each, and none without peer data", async () => {
	const env = await isolatePancodeEnv("pancode-ledger-peer-data-");
	try {
		const peers = await openPeerCollective({
			ledger: "peer-data",
			origin: "test",
			tasks: [
				{ title: "a", brief: "a" },
				{ title: "b", brief: "b" },
			],
		});
		const seats = await Promise.all(
			peers.tasks.map((task) => seatAttempt({ id: "peer-data", collective: peers.collective, task })),
		);
		const [a, b] = seats;
		assert.ok(a && b);
		const ledger = await hostLedger("peer-data");
		const message = (to: string, text: string) => ({
			collective: peers.collective,
			to: [to],
			body: { kind: "message" as const, text },
		});
		assert.ok(ledger.propose({ principal: "main" }, message(a.member, "before the join")).ok);
		const capabilities = {
			hostFacts: true,
			readBoard: true,
			propose: true,
			peerData: true,
			directive: true,
			abort: true,
		};
		for (const [seat, run] of [
			[a, "run-a"],
			[b, "run-b"],
		] as const) {
			joinAttemptSeat(seat, {
				agent: "scout",
				role: "explorer",
				run,
				node: "local",
				route: { target: "t", model: "m" },
				capabilities,
			});
		}
		assert.ok("id" in proposeFromSeat(b, message(a.member, "after the join"), undefined, env.dir));
		assert.ok(ledger.propose({ principal: "main" }, message(b.member, "for the other seat")).ok);
		let source: LedgerPageSource | undefined;
		let select: LedgerDeliverySelect | undefined;
		const stop = followSeat(
			a,
			{
				attach: (bound, deliver) => {
					source = bound;
					select = deliver;
				},
				wake: () => true,
			},
			() => true,
			true,
		);
		assert.ok(source && select);
		const page = source(0);
		assert.deepEqual(
			select(page.entries).map((delivery) => [delivery.from, delivery.text]),
			[[b.member, "after the join"]],
		);
		assert.deepEqual(select(page.entries), []);
		stop();
		followSeat(
			b,
			{ attach: (_bound, deliver) => assert.equal(deliver, undefined), wake: () => true },
			() => true,
			false,
		)();
	} finally {
		env.restore();
	}
});

test("a retried attempt keeps its task's seat once the earlier attempt ended, and a concurrent one takes a new seat", async () => {
	const env = await isolatePancodeEnv("pancode-ledger-retry-seat-");
	try {
		const peers = await openPeerCollective({ ledger: "retry", origin: "test", tasks: [{ title: "a", brief: "a" }] });
		const ref = { id: "retry", collective: peers.collective, task: peers.tasks[0] ?? "" };
		const first = await seatAttempt(ref);
		assert.ok(first);
		const live = await seatAttempt(ref);
		assert.notEqual(live?.member, first.member);
		const capabilities = {
			hostFacts: false,
			readBoard: false,
			propose: false,
			peerData: false,
			directive: false,
			abort: false,
		};
		joinAttemptSeat(first, {
			agent: "coder",
			role: "builder",
			run: "run-1",
			node: "local",
			route: { target: "t", model: "m" },
			capabilities,
		});
		endAttemptSeat(first, { ...projection().receipt, outcome: "failed" }, false);
		const retry = await seatAttempt(ref);
		assert.equal(retry?.member, first.member);
		assert.notEqual(retry?.attempt, first.attempt);
	} finally {
		env.restore();
	}
});

test("members of one board batch share their prompt prefix, so the stagger holds the rest behind the first", async () => {
	await isolateDispatchState();
	const spawned: Array<{ leaderDone: boolean; finish: () => void }> = [];
	let leaderDone = false;
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.fleet.staggerSharedPrefix = true;
	settings.fleet.retry.maxRetries = 0;
	const bundle = makeDispatchBundle(dispatchStubContext({ settings }), {
		spawnWorker: () => {
			let finish!: (result: SpawnedWorkerResult) => void;
			const promise = new Promise<SpawnedWorkerResult>((resolve) => {
				finish = resolve;
			});
			const index = spawned.length;
			const end = () => {
				if (index === 0) leaderDone = true;
				finish({ exitCode: 0, signal: null });
			};
			spawned.push({ leaderDone, finish: end });
			// The leader never streams, so only its exit (the finish loop below) releases a held follower. Unheld
			// followers end it at once.
			if (index === 2) spawned[0]?.finish();
			// A follower spawns after the batch returns, so it ends itself.
			if (index > 0) setImmediate(end);
			const worker: SpawnedWorker = {
				pid: 6_000 + index,
				promise,
				heartbeatAt: { current: 5, monotonic: 3 },
				events: (async function* () {
					yield { type: "message_start" };
					await promise;
				})(),
				abort: end,
			};
			return worker;
		},
	});
	await bundle.extension.start();
	try {
		const peers = await openPeerCollective({
			ledger: "board-batch",
			origin: "test",
			tasks: [1, 2, 3].map((n) => ({ title: `member ${n}`, brief: "Inspect the fixture." })),
		});
		const request = (task: string) => ({
			agentId: "scout",
			executionRole: "explorer" as const,
			task: "Inspect the fixture.",
			requestOrigin: "internal" as const,
			ledger: { id: "board-batch", collective: peers.collective, task },
		});
		const batch = await bundle.contract.dispatchBatch(peers.tasks.map(request));
		for (const member of spawned) member.finish();
		await batch.finalPromise.catch(() => undefined);
		assert.equal(spawned.length, 3);
		assert.deepEqual(
			spawned.map((member) => member.leaderDone),
			[false, true, true],
			"members 2 and 3 started before the first member's prefix was written",
		);
	} finally {
		for (const member of spawned) member.finish();
		await bundle.extension.stop?.();
		restoreDispatchState();
	}
});

test("the board roster rides after the shared prompt prefix, in each member's own tail", async () => {
	const env = await isolatePancodeEnv("pancode-ledger-roster-tail-");
	try {
		const peers = await openPeerCollective({
			ledger: "board",
			origin: "test",
			tasks: [{ title: "scout", brief: "Inspect" }],
		});
		const p = projection();
		const member = (count: number) =>
			buildDynamicPromptMessages(
				{
					agentId: "scout",
					executionRole: "explorer",
					task: "Inspect",
					ledger: { id: "board", collective: peers.collective, task: peers.tasks[0] ?? "" },
					briefing: "Shared batch briefing.",
					memorySection: "Shared memory.",
				},
				{ ledgerToolAvailable: true, ledgerAssignments: p.assignments.slice(0, count) },
			);
		const [first, second] = [member(1), member(2)];
		const ids = first.map((message) => message.id);
		// Only the board differs between members, and nothing shared follows it.
		assert.deepEqual(ids, ["dispatch-memory", "dispatch-briefing", "dispatch-agent-ledger"]);
		assert.notEqual(first.at(-1)?.body, second.at(-1)?.body);
		assert.deepEqual(first.slice(0, -1), second.slice(0, -1));
	} finally {
		env.restore();
	}
});
