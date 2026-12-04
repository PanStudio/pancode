// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join as joinPath } from "node:path";
import { test } from "node:test";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { telemetryRunsDirectory } from "../../src/core/telemetry/paths.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import {
	answeredKey,
	closeCollective,
	foldLedger,
	hostLedger,
	ledgerDir,
	openPeerCollective,
	readLedgerSource,
	renderLedgerBoard,
} from "../../src/domains/agentives/index.js";
import {
	projectLedgerAssignments,
	projectReceiptFindings,
	renderAgentLedgerSection,
} from "../../src/domains/dispatch/agent-ledger.js";
import {
	endAttemptSeat,
	followSeat,
	joinAttemptSeat,
	proposeFromSeat,
	seatAttempt,
} from "../../src/domains/dispatch/attempt-ledger.js";
import { endRecoveredAttempts } from "../../src/domains/dispatch/ledger-recovery.js";
import { recoverAbandonedRuns } from "../../src/domains/dispatch/orphan-recovery.js";
import { PREFIX_HOLD_FLOOR_TOKENS } from "../../src/domains/dispatch/prefix-stagger.js";
import { finishRunResult, settleFinishedRun } from "../../src/domains/dispatch/run-settlement.js";
import { openRunTelemetry, settleOrphanedRunJournal } from "../../src/domains/dispatch/run-telemetry.js";
import { openRunRegistry } from "../../src/domains/dispatch/state.js";
import type { LedgerDeliverySelect } from "../../src/domains/dispatch/worker-channel/ledger-pager.js";
import { buildDynamicPromptMessages, sharedPrefixSignature } from "../../src/domains/dispatch/worker-dynamic-prompt.js";
import type { SpawnedWorker, SpawnedWorkerResult } from "../../src/domains/dispatch/worker-spawn.js";
import { pruneSessionLedgers } from "../../src/domains/session/ledger-retention.js";
import { seedForkCallJournal } from "../../src/domains/telemetry/call-journal.js";
import type { SettledRunRecord } from "../../src/domains/telemetry/index.js";
import type { LedgerPageSource } from "../../src/lib/worker-wire/protocol.js";
import { toolPromptHintsForNames } from "../../src/tools/builtin-tool-catalog.js";
import { closeWhenSettled } from "../../src/tools/dispatch-ledger.js";
import { forkedContext, isolateDispatchState, makeDispatchBundle, restoreDispatchState } from "../harness/dispatch.js";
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
			board: { ledger: "board", collective: "c1" },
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
		answered: projectReceiptFindings(runs, readRun),
	};
}

test("a result that already prints each run's answer repeats none of its findings, and workers get timed board guidance", () => {
	const p = projection();
	assert.equal(p.assignments[0]?.task, "Locate the entry point");
	assert.equal(p.assignments[0]?.toolCalls, 7);
	assert.equal(p.assignments[0]?.grounding, "claimed:2 grounded:1");
	assert.equal(p.assignments[1]?.toolCalls, null);
	const post = (seq: number, claim: string) => ({
		id: `e${seq}`,
		seq,
		collective: "c1",
		author: { principal: "member" as const, member: "m1", run: p.sealed.id },
		body: { kind: "finding" as const, claim, path: "src/main.ts", line: 3 },
	});
	const board = renderLedgerBoard([post(1, "Entry"), post(2, "Peer-only note")], {
		answered: new Set(
			p.answered.flatMap((item) => item.findings.map((finding) => answeredKey(item.runId, finding.claim))),
		),
	});
	assert.doesNotMatch(board, /\bEntry\b/u);
	assert.match(board, /Peer-only note/u);
	const hint = toolPromptHintsForNames(["ledger"], "worker")[0]?.hint ?? "";
	assert.doesNotMatch(hint, /Before working|After inspection/u);
	assert.match(hint, /before starting/u);
	assert.match(hint, /as soon as you confirm/u);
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
		const messages = buildDynamicPromptMessages(
			{ agentId: "scout", executionRole: "explorer", task: "Inspect", ledger: ref },
			{ ledgerToolAvailable: true, ledgerAssignments: p.assignments },
		);
		const text = messages.find((message) => message.id === "dispatch-agent-ledger")?.body ?? "";
		assert.match(text, /Your assignment and scope are already on the board/u);
		assert.match(text, /Assignments:[\s\S]*scope undeclared/u);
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
			host: "local",
			route: { connection: "t", model: "m" },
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
			renderAgentLedgerSection({ ledger: "board", collective: peers.collective }) ?? "",
			/final report[\s\S]*fleet view sdk-run[\s\S]*preview truncated/u,
		);
		// A dispatch or collect result prints each run above the board, so how a run ended is not said twice.
		assert.equal(renderAgentLedgerSection({ ledger: "board", collective: peers.collective }, p.answered), null);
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
				host: "local",
				route: { connection: "t", model: "m" },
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
			host: "local",
			route: { connection: "t", model: "m" },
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

test("members of one board batch share their prompt prefix, so the stagger holds the rest behind the first when the prefix is worth a hold", async () => {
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
		// A small head costs less to prefill again than to wait for, so it names no group to hold for.
		assert.equal(sharedPrefixSignature("head", [], request("t")), null);
		assert.equal(typeof sharedPrefixSignature("n".repeat(4 * PREFIX_HOLD_FLOOR_TOKENS), [], request("t")), "string");
		// A fork's dynamic messages follow the run's own assignment, so only its history and system prompt count.
		const briefing = [{ id: "dispatch-briefing", body: "n".repeat(4 * PREFIX_HOLD_FLOOR_TOKENS), contentHash: "" }];
		assert.equal(typeof sharedPrefixSignature("head", briefing, request("t")), "string");
		assert.equal(sharedPrefixSignature("head", briefing, { ...request("t"), ...forkedContext(8) }), null);
		// Fork siblings sharing one seed match even when per-member briefings differ, while distinct seeds stay separate.
		const shared = forkedContext();
		assert.ok(shared.contextSeed);
		const otherSeed = {
			contextSeed: {
				...shared.contextSeed,
				provenance: { ...shared.contextSeed.provenance, contentHash: "b".repeat(64) },
			},
		};
		const forkSigA = sharedPrefixSignature(
			"head",
			[{ id: "dispatch-briefing", body: "member A brief", contentHash: "" }],
			{ ...request("a"), task: "Task A", ...shared },
		);
		const forkSigB = sharedPrefixSignature(
			"head",
			[{ id: "dispatch-briefing", body: "member B brief", contentHash: "" }],
			{ ...request("b"), task: "Task B", ...shared },
		);
		const forkSigOther = sharedPrefixSignature("head", [], { ...request("c"), task: "Task C", ...otherSeed });
		assert.equal(typeof forkSigA, "string");
		assert.equal(forkSigA, forkSigB);
		assert.notEqual(forkSigA, forkSigOther);
		const batch = await bundle.contract.dispatchBatch(peers.tasks.map((task) => ({ ...request(task), ...shared })));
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
		// Shared project orientation and context precede per-run workspace (such as a task worktree root).
		const ordered = buildDynamicPromptMessages(
			{ agentId: "coder", executionRole: "builder", task: "Edit" },
			{
				projectContextTier: "bounded",
				projectPrompt: {
					text: "handbook",
					pancodeMd: null,
					warnings: [],
					handbookFiles: ["PANCODE.md"],
					handbookSources: [{ path: "PANCODE.md", source: "# Rules\nKeep diffs small." }],
					supportFragments: ["<project-orientation>repo map</project-orientation>"],
				},
				workspace: { root: "/tmp/wt-1", checkout: "/repo", python: null, entries: ["src"], truncated: false },
			},
		).map((message) => message.id);
		assert.deepEqual(ordered, ["dispatch-project-orientation", "dispatch-project-context", "dispatch-workspace"]);
		assert.deepEqual(first.slice(0, -1), second.slice(0, -1));
	} finally {
		env.restore();
	}
});

test("two collectives on one session ledger render apart, and a backgrounded one closes once its runs settle", async () => {
	const env = await isolatePancodeEnv("pancode-ledger-session-");
	try {
		const join = {
			agent: "scout",
			role: "explorer",
			host: "local",
			route: { connection: "t", model: "m" },
			capabilities: {
				hostFacts: false,
				readBoard: false,
				propose: false,
				peerData: false,
				directive: false,
				abort: false,
			},
		};
		const report = (text: string) => ({
			outcome: "succeeded" as const,
			outcomeDetail: null,
			output: { state: "final" as const, text, bytes: text.length, truncated: false },
		});
		const boards = [];
		for (const name of ["alpha", "beta"]) {
			const peers = await openPeerCollective({
				ledger: "session-1",
				origin: name,
				tasks: [
					{ title: name, brief: name },
					{ title: `${name} follow-up`, brief: name },
				],
			});
			const seat = await seatAttempt({ id: "session-1", collective: peers.collective, task: peers.tasks[0] ?? "" });
			assert.ok(seat);
			joinAttemptSeat(seat, { ...join, run: `${name}-run` });
			endAttemptSeat(seat, report(`${name} report`), false);
			boards.push(peers);
		}
		const [alpha, beta] = boards;
		assert.ok(alpha && beta && alpha.collective !== beta.collective);
		const alphaText = renderAgentLedgerSection({ ledger: "session-1", collective: alpha.collective }) ?? "";
		assert.match(alphaText, /alpha report/u);
		assert.doesNotMatch(alphaText, /beta report/u);
		assert.doesNotMatch(
			renderAgentLedgerSection({ ledger: "session-1", collective: beta.collective }) ?? "",
			/alpha report/u,
		);

		let settle = () => {};
		const settled = new Promise<void>((resolve) => {
			settle = resolve;
		});
		closeWhenSettled(alpha, settled, [alpha.tasks[1] ?? ""]);
		const view = () =>
			foldLedger(readLedgerSource("session-1").entries).collectives.find((c) => c.id === alpha.collective);
		assert.equal(view()?.tasks[1]?.skipped, "unneeded");
		assert.equal(view()?.close, undefined);
		settle();
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(view()?.close?.outcome, "partial");
		assert.equal(
			foldLedger(readLedgerSource("session-1").entries).collectives.find((c) => c.id === beta.collective)?.close,
			undefined,
		);
		await closeCollective("session-1", beta.collective);
	} finally {
		env.restore();
	}
});

test("startup recovery ends a dead host's ledger attempts with their settled runs and closes what nothing still runs", async () => {
	const env = await isolatePancodeEnv("pancode-ledger-recovery-");
	try {
		const registry = openRunRegistry({ maxRuns: 10 });
		const row = (task: string, sessionId: string | null) =>
			registry.create({
				agentId: "scout",
				executionRole: "explorer",
				task,
				connectionId: "local",
				wireModelId: "model",
				runtimeId: "openai",
				runtimeKind: "http",
				sessionId,
				cwd: env.dir,
			});
		const dead = row("dead host", "s-dead");
		const alive = row("still running", "s-dead");
		const sessionless = row("no session", null);
		const join = {
			agent: "scout",
			role: "explorer",
			host: "local",
			route: { connection: "t", model: "m" },
			capabilities: {
				hostFacts: false,
				readBoard: false,
				propose: false,
				peerData: false,
				directive: false,
				abort: false,
			},
		};
		const seated = async (ledger: string, runId: string | null, tasks = 1) => {
			const peers = await openPeerCollective({
				ledger,
				origin: "crashed",
				tasks: Array.from({ length: tasks }, (_, at) => ({ title: `t${at}`, brief: "Inspect" })),
			});
			const seat = await seatAttempt({ id: ledger, collective: peers.collective, task: peers.tasks[0] ?? "" });
			assert.ok(seat);
			if (runId !== null) joinAttemptSeat(seat, { ...join, run: runId });
			if (tasks > 1) await seatAttempt({ id: ledger, collective: peers.collective, task: peers.tasks[1] ?? "" });
			if (runId !== null)
				registry.update(runId, {
					status: "running",
					pid: runId === alive.id ? process.pid : 999_999,
					heartbeatAt: dead.startedAt,
					ledgerLocator: { ledger, collective: peers.collective, member: seat.member },
				});
			return peers.collective;
		};
		const crashed = await seated("s-dead", dead.id, 2);
		const running = await seated("s-dead", alive.id);
		const orphan = await seated("g-sessionless", sessionless.id);
		await registry.persist();
		const directory = joinPath(telemetryRunsDirectory(pancodeStateDir()), dead.id);
		const journal = await openRunTelemetry(
			{ sessionId: "s-dead", runId: dead.id, agent: { role: "worker", id: dead.id } },
			directory,
		);
		journal.feed({ kind: "open", runId: dead.id, agentId: "scout" }, 1_000_000);
		await journal.close();

		const runs = openRunRegistry({ maxRuns: 10 });
		const recovered = recoverAbandonedRuns(runs);
		const settlement = recovered.unsettled.find(({ runId }) => runId === dead.id)?.settlement;
		assert.ok(settlement);
		await settleOrphanedRunJournal(directory, settlement);
		await endRecoveredAttempts(runs, [dead.id, alive.id, sessionless.id], pancodeStateDir());

		const collectives = (ledger: string) => foldLedger(readLedgerSource(ledger).entries).collectives;
		const view = collectives("s-dead").find((collective) => collective.id === crashed);
		const ended = view?.attempts.find((attempt) => attempt.run === dead.id)?.end;
		assert.equal(ended?.outcome, "stalled");
		assert.match(ended?.settlement ?? "", /^[0-9a-f]{64}$/u);
		assert.equal(view?.attempts.find((attempt) => attempt.run === undefined)?.end?.outcome, "abandoned");
		assert.ok(view?.close, "the dead host's collective closes");
		assert.equal(collectives("s-dead").find((collective) => collective.id === running)?.close, undefined);
		assert.equal(collectives("g-sessionless").find((collective) => collective.id === orphan)?.close, undefined);
		await closeCollective("s-dead", running);
		await closeCollective("g-sessionless", orphan);
	} finally {
		env.restore();
	}
});

test("deleting a session prunes its ledger and each deleted ancestor's no recorded fork still reads, never a sessionless one", async () => {
	const env = await isolatePancodeEnv("pancode-ledger-retention-");
	try {
		const stateDir = pancodeStateDir();
		const sessionDir = (id: string) => joinPath(stateDir, "sessions", "w", id);
		const ledgers = ["session-p", "session-f", "session-g", "session-u", "ledger-x"];
		for (const id of ledgers.slice(0, 4)) mkdirSync(sessionDir(id), { recursive: true });
		for (const [id, parent] of [
			["session-f", "session-p"],
			["session-g", "session-f"],
		] as const) {
			seedForkCallJournal(stateDir, id, {
				parentSessionId: parent,
				parentCwdHash: "w",
				parentTurnId: `turn-${parent}`,
				parentTurnAt: new Date().toISOString(),
			});
		}
		for (const id of ledgers) {
			const peers = await openPeerCollective({
				ledger: id,
				origin: "dispatch",
				tasks: [{ title: "scout", brief: "Inspect" }],
			});
			await closeCollective(id, peers.collective);
		}
		const kept = () => ledgers.filter((id) => existsSync(ledgerDir(id)));
		const remove = async (id: string) => {
			rmSync(sessionDir(id), { recursive: true });
			await pruneSessionLedgers(stateDir, id);
		};

		await remove("session-p");
		await remove("session-f");
		assert.deepEqual(kept(), ledgers, "the recorded fork session-g still reads both deleted ancestors");

		const running = await openPeerCollective({
			ledger: "session-g",
			origin: "dispatch",
			tasks: [{ title: "scout", brief: "Inspect" }],
		});
		await remove("session-g");
		assert.deepEqual(kept(), ["session-g", "session-u", "ledger-x"], "a writer with an open collective keeps its files");
		await closeCollective("session-g", running.collective);
		await pruneSessionLedgers(stateDir, "session-g");
		assert.deepEqual(kept(), ["session-u", "ledger-x"]);
	} finally {
		env.restore();
	}
});
