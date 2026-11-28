// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	parseCollectiveTarget,
	renderCollectivesView,
	resolveAgentLedgerId,
} from "../../src/cli/fleet-view-collective.js";
import { settleDispatchedRuns } from "../../src/cli/modes/headless-dispatched-runs.js";
import type { TelemetryContext } from "../../src/core/telemetry/context.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import { telemetrySessionDirectory } from "../../src/core/telemetry/paths.js";
import { reduceRunLifecycle } from "../../src/core/views/run-lifecycle.js";
import type { CollectiveView, LedgerSource } from "../../src/domains/agentives/index.js";
import type { RunEnvelope } from "../../src/domains/dispatch/types.js";
import { openCallJournal } from "../../src/domains/telemetry/call-journal.js";
import {
	collectiveRights,
	createCollectivesViewFollower,
	createCollectivesViewService,
	isCollectiveSettled,
	readSessionForkAncestors,
	resolveSessionCollectivesScope,
	sliceSourceAtCutoff,
	waitForCollectivesSettlement,
} from "../../src/session-control/collectives-view.js";

type LedgerEntry = LedgerSource["entries"][number];
type CollectivePolicy = CollectiveView["policy"];
type FlowRestrictionSet = LedgerSource["flows"] extends ReadonlyMap<string, infer V> ? V : never;

const BASE_POLICY: CollectivePolicy = {
	form: "peers",
	audience: "all",
	isolation: "unenforced",
	settle: { kind: "all" },
	failure: "stop",
	carry: "none",
	limits: { workers: 4, writers: 2 },
	origin: "main",
};

const COUNCIL_POLICY: CollectivePolicy = {
	form: "peers",
	audience: "round",
	isolation: "unenforced",
	settle: { kind: "synthesis", synthesis: "judge" },
	failure: "continue",
	carry: "none",
	limits: { workers: 4, writers: 0 },
	origin: "main",
};

const TEST_CAPS = {
	hostFacts: true,
	readBoard: true,
	propose: true,
	peerData: true,
	directive: false,
	abort: false,
} as const;

function makeEntry(
	seq: number,
	collective: string,
	body: LedgerEntry["body"],
	extra: Partial<Pick<LedgerEntry, "at" | "aud" | "author" | "epoch" | "flow" | "refs" | "to">> = {},
): LedgerEntry {
	return {
		v: 1,
		id: `e${seq}`,
		seq,
		epoch: extra.epoch ?? 1,
		prev: seq === 1 ? "0".repeat(64) : `prev${seq - 1}`.padEnd(64, "0"),
		at: extra.at ?? `2026-04-20T12:00:${String(seq).padStart(2, "0")}.000Z`,
		collective,
		author: extra.author ?? { principal: "host" },
		aud: extra.aud ?? "all",
		body,
		...(extra.flow !== undefined ? { flow: extra.flow } : {}),
		...(extra.refs !== undefined ? { refs: extra.refs } : {}),
		...(extra.to !== undefined ? { to: extra.to } : {}),
	};
}

const TEST_WRITER = { pancodeVersion: "0.0.0-test", piVersion: "0.0.0-test" };

async function writeForkRecord(
	stateDir: string,
	sessionId: string,
	parentSessionId: string,
	parentTurnAt: string,
): Promise<void> {
	const context: TelemetryContext = { sessionId, agent: { role: "main", id: sessionId } };
	const journal = await openCallJournal({
		directory: telemetrySessionDirectory(stateDir, sessionId),
		context,
		writer: TEST_WRITER,
	});
	journal.enqueue({
		kind: "session.forked",
		ctx: context,
		wallMs: Date.now(),
		mono: performance.now(),
		data: {
			parentSessionId,
			parentCwdHash: "0".repeat(16),
			parentTurnId: "turn-1",
			parentTurnAt,
		},
	});
	await journal.flush();
	await journal.close();
}

function makeSource(
	ledger: string,
	entries: LedgerEntry[],
	options: { epoch?: number; flows?: ReadonlyMap<string, FlowRestrictionSet> } = {},
): LedgerSource {
	return {
		ledger,
		epoch: options.epoch ?? 1,
		entries,
		flows: options.flows ?? new Map(),
	};
}

function makeRunEnvelope(id: string, rootRunId: string, terminal: boolean): RunEnvelope {
	return {
		id,
		agentId: "worker-a",
		task: "do work",
		state: terminal ? "settled" : "running",
		startedAt: "2026-04-20T12:00:01.000Z",
		...(terminal ? { endedAt: "2026-04-20T12:00:05.000Z", outcome: "succeeded" } : {}),
		lineage: { parentRunId: rootRunId, rootRunId, depth: 1, attempt: 0 },
	} as unknown as RunEnvelope;
}

test("snapshot, paged deltas, run lifecycle join, and epoch-change resync over CollectivesViewService", () => {
	let current = makeSource("sess-1", [
		makeEntry(1, "c1", { kind: "collective.open", ...BASE_POLICY }),
		makeEntry(2, "c1", { kind: "task.assign", member: "m1", attempt: "a1" }),
		makeEntry(3, "c1", {
			kind: "member.join",
			member: "m1",
			attempt: "a1",
			agent: "coder",
			role: "builder",
			run: "run-1",
			node: "local",
			route: { connection: "default", model: "test-model" },
			capabilities: TEST_CAPS,
		}),
		makeEntry(
			4,
			"c1",
			{ kind: "finding", claim: "found bug", path: "src/a.ts", line: 12 },
			{
				author: { principal: "member", member: "m1", run: "run-1" },
			},
		),
		makeEntry(5, "c1", { kind: "directive", target: "m1", sequence: 1, bytes: 42, hash: "1".repeat(64) }),
		makeEntry(6, "c1", {
			kind: "grant",
			request: "g1",
			member: "m1",
			tool: "shell",
			actionClass: "exec",
			state: "pending",
		}),
	]);

	const lifecycle = reduceRunLifecycle(
		reduceRunLifecycle(undefined, { kind: "started", runId: "run-1", outcome: null }),
		{ kind: "ended", runId: "run-1", outcome: "succeeded" },
	);

	const service = createCollectivesViewService({
		liveSource: () => current,
		runLifecycle: (runId) => (runId === "run-1" ? lifecycle : undefined),
	});

	const scope = { ledger: "sess-1", reader: { role: "coord" as const } };
	const snap = service.snapshot(scope);
	strictEqual(snap.ledger, "sess-1");
	deepStrictEqual(snap.cursor, { ledger: "sess-1", epoch: 1, seq: 6 });
	strictEqual(snap.collectives.length, 1);
	const c1 = snap.collectives[0];
	ok(c1 !== undefined);
	strictEqual(c1.id, "c1");
	strictEqual(c1.status, "open");
	deepStrictEqual(c1.rights, { read: true, collect: true, control: true });
	strictEqual(c1.inheritedFrom, undefined);
	strictEqual(c1.runLifecycles?.["run-1"]?.view, "done");
	strictEqual(c1.directives.length, 1);
	strictEqual(c1.directives[0]?.bytes, 42);
	strictEqual("text" in (c1.directives[0] as object), false);
	strictEqual(c1.grants.length, 1);
	strictEqual("args" in (c1.grants[0] as object), false);

	// Paged deltas from seq 1 with a tight byte cap to force paging
	const page1 = service.deltas(scope, { ledger: "sess-1", epoch: 1, seq: 1 }, 500);
	strictEqual(page1.resync, false);
	ok(page1.entries.length > 0);
	strictEqual(page1.more, true);
	strictEqual("prev" in (page1.entries[0] as object), false);
	strictEqual("flow" in (page1.entries[0] as object), false);

	const page2 = service.deltas(scope, page1.cursor);
	strictEqual(page2.resync, false);
	strictEqual(page2.more, false);
	deepStrictEqual(page2.cursor, { ledger: "sess-1", epoch: 1, seq: 6 });

	// Epoch bump (resume / compaction) triggers resync
	current = makeSource(
		"sess-1",
		[
			...current.entries,
			makeEntry(7, "c1", { kind: "collective.close", outcome: "succeeded", manifest: "a".repeat(64) }),
		],
		{ epoch: 2 },
	);
	const resync = service.deltas(scope, page2.cursor);
	strictEqual(resync.resync, true);
	const refreshed = service.snapshot(scope);
	deepStrictEqual(refreshed.cursor, { ledger: "sess-1", epoch: 2, seq: 7 });
	const closedC1 = refreshed.collectives[0];
	ok(closedC1 !== undefined);
	strictEqual(closedC1.status, "closed");
	strictEqual(isCollectiveSettled(closedC1), true);
});

test("audience round barrier and flow restriction fail-closed filtering", () => {
	const digest = "f".repeat(64);
	const flowSet: FlowRestrictionSet = {
		version: 1,
		restrictions: [{ ruleId: "secret-rule", policyHash: "2".repeat(64), sourceRef: ".env", recipients: ["main"] }],
	};
	const source = makeSource(
		"sess-council",
		[
			makeEntry(1, "c1", { kind: "collective.open", ...COUNCIL_POLICY }),
			makeEntry(
				2,
				"c1",
				{ kind: "finding", claim: "m1 secret round-0 finding" },
				{ author: { principal: "member", member: "m1" }, aud: "round:1:m1", flow: digest },
			),
			makeEntry(
				3,
				"c1",
				{ kind: "finding", claim: "m1 public round-0 finding" },
				{ author: { principal: "member", member: "m1" }, aud: "round:1:m1" },
			),
		],
		{ flows: new Map([[digest, flowSet]]) },
	);

	const service = createCollectivesViewService({ liveSource: () => source });

	// Peer m2 before round.barrier cannot see m1's round-0 finding OR restricted entry
	const m2Before = service.snapshot({
		ledger: "sess-council",
		reader: { role: "member", collective: "c1", member: "m2" },
	});
	strictEqual(m2Before.collectives[0]?.board.findings.length, 0);
	deepStrictEqual(m2Before.collectives[0]?.rights, { read: true, collect: false, control: false });

	// Coord without flowAdmits sees public finding, NOT flow-restricted finding (fail-closed)
	const coordRestricted = service.snapshot({
		ledger: "sess-council",
		reader: { role: "coord" },
	});
	strictEqual(coordRestricted.collectives[0]?.board.findings.length, 1);
	strictEqual(coordRestricted.collectives[0]?.board.findings[0]?.claim, "m1 public round-0 finding");

	// Coord with admitting flowAdmits sees both findings; restricted delta carries restricted:true and no flow field
	const coordAdmitted = service.deltas(
		{
			ledger: "sess-council",
			reader: { role: "coord", flowAdmits: () => true },
		},
		{ ledger: "sess-council", epoch: 1, seq: 1 },
	);
	strictEqual(coordAdmitted.resync, false);
	strictEqual(coordAdmitted.entries.length, 2);
	strictEqual(coordAdmitted.entries[0]?.restricted, true);
	strictEqual("flow" in (coordAdmitted.entries[0] as object), false);
});

test("D16 fork cutoffs, ancestor inheritance, and read/collect/control rights", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pancode-v1-fork-"));
	try {
		// Record a two-hop fork: grand -> parent (cutoff T10) -> child (cutoff T05)
		await writeForkRecord(dir, "sess-parent", "sess-grand", "2026-04-20T12:00:10.000Z");
		await writeForkRecord(dir, "sess-child", "sess-parent", "2026-04-20T12:00:05.000Z");

		const ancestors = readSessionForkAncestors(dir, "sess-child");
		deepStrictEqual(ancestors, [
			{ ledger: "sess-grand", cutoffAt: "2026-04-20T12:00:05.000Z", parentTurnId: "turn-1" },
			{ ledger: "sess-parent", cutoffAt: "2026-04-20T12:00:05.000Z", parentTurnId: "turn-1" },
		]);

		const parentEntries = [
			makeEntry(1, "c1", { kind: "collective.open", ...BASE_POLICY }, { at: "2026-04-20T12:00:01.000Z" }),
			makeEntry(2, "c1", { kind: "finding", claim: "before fork" }, { at: "2026-04-20T12:00:04.000Z" }),
			makeEntry(3, "c1", { kind: "finding", claim: "after fork" }, { at: "2026-04-20T12:00:09.000Z" }),
		];
		const sliced = sliceSourceAtCutoff(makeSource("sess-parent", parentEntries), {
			cutoffAt: "2026-04-20T12:00:05.000Z",
		});
		strictEqual(sliced.entries.length, 2);
		strictEqual(sliced.entries[1]?.seq, 2);

		const sources = new Map<string, LedgerSource>([
			["sess-parent", makeSource("sess-parent", parentEntries)],
			["sess-grand", makeSource("sess-grand", [])],
			[
				"sess-child",
				makeSource("sess-child", [
					makeEntry(1, "c2", { kind: "collective.open", ...BASE_POLICY }, { at: "2026-04-20T12:00:06.000Z" }),
				]),
			],
		]);

		const scope = resolveSessionCollectivesScope(dir, "sess-child", { role: "coord" });
		const service = createCollectivesViewService({
			liveSource: (ledger) => sources.get(ledger) ?? makeSource(ledger, []),
		});
		const snap = service.snapshot(scope);
		strictEqual(snap.collectives.length, 2);

		const own = snap.collectives.find((c) => c.id === "c2");
		const inherited = snap.collectives.find((c) => c.id === "c1");
		ok(own !== undefined && inherited !== undefined);
		strictEqual(own.inheritedFrom, undefined);
		deepStrictEqual(own.rights, { read: true, collect: true, control: true });

		deepStrictEqual(inherited.inheritedFrom, {
			ledger: "sess-parent",
			cutoffAt: "2026-04-20T12:00:05.000Z",
			parentTurnId: "turn-1",
		});
		deepStrictEqual(inherited.rights, { read: true, collect: true, control: false });
		strictEqual(inherited.board.findings.length, 1);
		strictEqual(inherited.board.findings[0]?.claim, "before fork");

		// Once collected, inherited collective drops collect right too
		const collectedRights = collectiveRights({ collectedBy: "sess-child" }, { role: "coord" }, true);
		deepStrictEqual(collectedRights, { read: true, collect: false, control: false });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("follower coalesces ledger.appended events and headless wait resolves without polling (R34)", async () => {
	const hub = createTelemetryHub();
	let entries: LedgerEntry[] = [makeEntry(1, "c1", { kind: "collective.open", ...BASE_POLICY })];
	const ancestorSource = makeSource("sess-ancestor", [
		// Unsettled ancestor collective must NOT block the forked session's headless wait!
		makeEntry(1, "c99", { kind: "collective.open", ...BASE_POLICY }),
	]);
	const service = createCollectivesViewService({
		hub,
		liveSource: (ledger) => (ledger === "sess-ancestor" ? ancestorSource : makeSource("sess-live", entries)),
	});
	const scope = {
		ledger: "sess-live",
		reader: { role: "coord" as const },
		inherited: [{ ledger: "sess-ancestor" }],
	};

	const updates: string[] = [];
	let resolveFollowerUpdate: (() => void) | null = null;
	const followerUpdated = new Promise<void>((resolve) => {
		resolveFollowerUpdate = resolve;
	});
	const follower = createCollectivesViewFollower(service, scope, {
		coalesceMs: 10,
		onUpdate: (u) => {
			updates.push(`${u.kind}:${u.snapshot.cursor.seq}`);
			if (u.snapshot.cursor.seq >= 2) resolveFollowerUpdate?.();
		},
	});

	let runTerminal = false;
	const rootRunId = "run-root";
	const dispatch = {
		listRuns: () => [makeRunEnvelope("run-child-1", rootRunId, runTerminal)],
	};
	const runListeners = new Set<(runId: string) => void>();

	const startMs = Date.now();
	const settlementPromise = settleDispatchedRuns(dispatch, rootRunId, () => false, {
		collectives: {
			service,
			scope,
			subscribeRunEnd: (listener) => {
				runListeners.add(listener);
				return () => runListeners.delete(listener);
			},
		},
	});

	// Emit collective close + ledger.appended + run end after 25ms (well below the old 500ms poll!)
	setTimeout(() => {
		entries = [
			...entries,
			makeEntry(2, "c1", { kind: "collective.close", outcome: "succeeded", manifest: "b".repeat(64) }),
		];
		hub.emit("ledger.appended", { ledger: "sess-live", seq: 2 });
		runTerminal = true;
		for (const listener of runListeners) listener("run-child-1");
	}, 25);

	const settlement = await settlementPromise;
	const elapsedMs = Date.now() - startMs;
	await followerUpdated;
	follower.stop();

	strictEqual(settlement.live.length, 0);
	strictEqual(settlement.undelivered.length, 0);
	strictEqual(settlement.collectives?.length, 1);
	strictEqual(settlement.collectives?.[0]?.id, "c1");
	strictEqual(settlement.collectives?.[0]?.status, "closed");
	ok(elapsedMs < 350, `expected event-driven settlement well under 500ms poll, took ${elapsedMs}ms`);
	ok(updates.includes("deltas:2"));

	// Shutdown wakes waitForCollectivesSettlement immediately even when an owned collective stays open
	const openService = createCollectivesViewService({
		liveSource: () => makeSource("sess-open", [makeEntry(1, "c1", { kind: "collective.open", ...BASE_POLICY })]),
	});
	let shuttingDown = false;
	const shutdownListeners = new Set<() => void>();
	const waitPromise = waitForCollectivesSettlement(
		openService,
		{ ledger: "sess-open", reader: { role: "coord" } },
		{
			isShuttingDown: () => shuttingDown,
			onShutdown: (listener) => {
				shutdownListeners.add(listener);
				return () => shutdownListeners.delete(listener);
			},
		},
	);
	setTimeout(() => {
		shuttingDown = true;
		for (const listener of shutdownListeners) listener();
	}, 15);
	const waitResult = await waitPromise;
	strictEqual(waitResult.settled, false);
	strictEqual(waitResult.interrupted, true);
});

test("CLI collective target parsing, ledger resolution, disk damage warning, and sanitized rendering", () => {
	deepStrictEqual(parseCollectiveTarget("sess-abc:c3"), { ledgerInput: "sess-abc", collectiveId: "c3" });
	deepStrictEqual(parseCollectiveTarget("sess-abc:not-a-collective"), { ledgerInput: "sess-abc:not-a-collective" });
	deepStrictEqual(parseCollectiveTarget("fleet-1234"), { ledgerInput: "fleet-1234" });

	const root = mkdtempSync(join(tmpdir(), "pancode-v1-ledgers-"));
	try {
		mkdirSync(join(root, "sess-alpha-1"));
		mkdirSync(join(root, "sess-beta-2"));
		deepStrictEqual(resolveAgentLedgerId("sess-alpha", root), { ledgerId: "sess-alpha-1" });
		deepStrictEqual(resolveAgentLedgerId("sess-", root), { candidates: ["sess-alpha-1", "sess-beta-2"] });

		// Interior corrupt line on disk surfaces fail-closed INTEGRITY WARNING without throwing
		const badDir = join(root, "sess-damaged");
		mkdirSync(badDir);
		writeFileSync(join(badDir, "000001.seg"), '{"corrupt":true}\n{"also":"after"}\n', "utf8");
		const diskService = createCollectivesViewService({ root });
		const diskSnap = diskService.snapshot({ ledger: "sess-damaged", reader: { role: "coord" } });
		ok(diskSnap.damage?.["sess-damaged"] !== undefined);
		const damageRendered = renderCollectivesView(diskSnap, { width: 100 }).join("\n");
		match(damageRendered, /INTEGRITY WARNING \(sess-damaged\)/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}

	const esc = String.fromCharCode(27);
	const source = makeSource("sess-render", [
		makeEntry(1, "c1", { kind: "collective.open", ...BASE_POLICY }),
		makeEntry(
			2,
			"c1",
			{ kind: "finding", claim: `evil ${esc}[31mred${esc}[0m finding` },
			{ author: { principal: "member", member: "m1" } },
		),
		makeEntry(3, "c1", { kind: "directive", target: "m1", sequence: 1, bytes: 18, hash: "3".repeat(64) }),
		makeEntry(4, "c1", {
			kind: "grant",
			request: "g1",
			member: "m1",
			tool: "edit",
			actionClass: "write",
			state: "pending",
		}),
	]);
	const service = createCollectivesViewService({ liveSource: () => source });
	const snap = service.snapshot({ ledger: "sess-render", reader: { role: "coord" } });
	const rendered = renderCollectivesView(snap, { width: 100 }).join("\n");

	match(rendered, /isolation unenforced/);
	match(rendered, /board \(untrusted peer data; PanCode has not verified it\)/);
	match(rendered, /evil red finding/);
	strictEqual(rendered.includes(`${esc}[`), false);
	match(rendered, /directives \(1\):/);
	match(rendered, /grants \(1\):/);

	const mixedCaps = makeSource("sess-caps", [
		makeEntry(1, "c1", { kind: "collective.open", ...BASE_POLICY }),
		makeEntry(2, "c1", {
			kind: "member.join",
			member: "m1",
			attempt: "a1",
			agent: "coder",
			role: "builder",
			run: "r1",
			node: "local",
			route: { connection: "claude-sdk", model: "claude-sonnet-4-6" },
			capabilities: { hostFacts: true, readBoard: true, propose: true, peerData: false, directive: true, abort: true },
		}),
		makeEntry(3, "c1", {
			kind: "member.join",
			member: "m2",
			attempt: "a2",
			agent: "coder",
			role: "builder",
			run: "r2",
			node: "local",
			route: { connection: "codex-cli", model: "gpt-6-luna" },
			capabilities: { hostFacts: true, readBoard: false, propose: false, peerData: false, directive: false, abort: true },
		}),
		makeEntry(4, "c1", {
			kind: "member.join",
			member: "m3",
			attempt: "a3",
			agent: "antigravity",
			role: "builder",
			run: "r3",
			node: "local",
			route: { connection: "antigravity", model: "gemini-3.8-pro" },
			capabilities: { hostFacts: true, readBoard: false, propose: false, peerData: false, directive: true, abort: true },
		}),
	]);
	const capsSnap = createCollectivesViewService({ liveSource: () => mixedCaps }).snapshot({
		ledger: "sess-caps",
		reader: { role: "coord" },
	});
	const capsRendered = renderCollectivesView(capsSnap, { width: 120 }).join("\n");
	match(capsRendered, /caps: hostFacts=yes readBoard=yes propose=yes peerData=no directive=yes abort=yes/);
	match(capsRendered, /caps: hostFacts=yes readBoard=no propose=no peerData=no directive=no abort=yes/);
	match(capsRendered, /caps: hostFacts=yes readBoard=no propose=no peerData=no directive=yes abort=yes/);
});

test("resolveSessionCollectivesScope normalizes non-ledger-safe session ids and follower keeps snapshot cursor in sync on invisible deltas", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pancode-v1-norm-"));
	try {
		await writeForkRecord(dir, "_child-2", "_parent-1", "2026-04-20T12:00:05.000Z");
		const scope = resolveSessionCollectivesScope(dir, "_child-2", { role: "coord" });
		strictEqual(scope.ledger, "g-_child-2");
		strictEqual(scope.inherited?.length, 1);
		strictEqual(scope.inherited?.[0]?.ledger, "g-_parent-1");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}

	const entries: LedgerEntry[] = [makeEntry(1, "c1", { kind: "collective.open", ...BASE_POLICY })];
	const service = createCollectivesViewService({
		liveSource: () => makeSource("sess-invisible", entries),
	});
	let updates = 0;
	const follower = createCollectivesViewFollower(
		service,
		{ ledger: "sess-invisible", reader: { role: "member", collective: "c1", member: "m1" } },
		{
			coalesceMs: 0,
			onUpdate: () => {
				updates += 1;
			},
		},
	);
	try {
		strictEqual(follower.cursor().seq, 1);
		strictEqual(follower.snapshot().cursor.seq, 1);
		// Append a coord-only entry (invisible to member m1), advancing seq to 2.
		entries.push(
			makeEntry(
				2,
				"c1",
				{ kind: "directive", target: "m2", sequence: 1, bytes: 12, hash: "4".repeat(64) },
				{ author: { principal: "operator" }, aud: "coord" },
			),
		);
		strictEqual(follower.pull(), true);
		strictEqual(updates, 0);
		strictEqual(follower.cursor().seq, 2);
		strictEqual(follower.snapshot().cursor.seq, 2);
	} finally {
		follower.stop();
	}
});
