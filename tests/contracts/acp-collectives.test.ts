// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { Value } from "typebox/value";
import { servePancodeAcpAgent } from "../../src/acp/server.js";
import type {
	AcpCollectivesDeltasSource,
	AcpCollectivesProvider,
	AcpCollectivesScopedSource,
	AcpCollectivesSignal,
	AcpCollectivesSnapshotSource,
	AcpCollectivesViewScope,
} from "../../src/acp/server-collectives.js";
import type { AcpServerChat } from "../../src/acp/server-options.js";
import type { AcpJsonRpcPeerTransport } from "../../src/acp/transport.js";
import {
	ACP_COLLECTIVES_DELTAS_METHOD,
	ACP_COLLECTIVES_FOLLOW_METHOD,
	ACP_COLLECTIVES_META_KEY,
	ACP_COLLECTIVES_SNAPSHOT_METHOD,
	ACP_COLLECTIVES_UPDATE_NOTIFICATION,
} from "../../src/acp/types.js";
import {
	AcpCollectivesCapability,
	AcpCollectivesDeltas,
	AcpCollectivesFollowResult,
	AcpCollectivesSnapshot,
	AcpCollectivesUpdateNotification,
} from "../../src/acp/types-collectives.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import type { LedgerViewEntry } from "../../src/domains/agentives/index.js";
import { hostLedger, onHostLedgerAppend, releaseHostLedger } from "../../src/domains/agentives/index.js";
import { createCollectivesViewService } from "../../src/session-control/collectives-view.js";

function sampleCollective(): AcpCollectivesScopedSource {
	return {
		id: "c1",
		ledger: "s1",
		status: "open",
		policy: {
			form: "competitors",
			audience: "slot",
			carry: "none",
			failure: "continue",
			settle: { kind: "winner", confirm: "policy" },
			limits: { workers: 4, writers: 2 },
			origin: "dispatch",
			isolation: "unenforced",
		},
		opened: "2026-11-28T17:00:00.000Z",
		tasks: [
			{
				id: "t1",
				rev: 1,
				state: "running",
				def: {
					title: "Candidate A",
					writes: ["src/secret-path.ts"],
					dependsOn: [],
					brief: "b".repeat(64),
				},
				attempts: ["e2"],
			},
		],
		members: [
			{
				id: "m1",
				join: {
					agent: "worker-a",
					role: "worker",
					run: "run-1",
					node: "local",
					route: { connection: "openai", model: "gpt-5" },
					capabilities: {
						hostFacts: true,
						readBoard: true,
						propose: true,
						peerData: true,
						directive: false,
						abort: true,
					},
				},
				attempts: ["e2"],
				live: true,
			},
		],
		attempts: [
			{
				id: "e2",
				task: "t1",
				rev: 1,
				slot: 1,
				member: "m1",
				run: "run-1",
				joined: true,
				end: {
					entry: "e3",
					run: "run-1",
					outcome: "succeeded",
					settlement: "c".repeat(64),
					preview: "sensitive output snippet",
					evidence: "ev-bundle-1",
				},
			},
		],
		board: {
			claims: [
				{
					id: "e4",
					at: "2026-11-28T17:00:03.000Z",
					author: { principal: "member", member: "m1" },
					scope: ["src/a.ts"],
					intent: "working on a",
					active: true,
				},
			],
			findings: [
				{
					id: "e5",
					at: "2026-11-28T17:00:04.000Z",
					author: { principal: "member", member: "m1" },
					claim: "found a bug",
					path: "src/a.ts",
					line: 12,
				},
			],
			messages: [],
			reviews: [],
			proposals: [],
			submissions: [],
		},
		round: 1,
		barriers: [{ round: 1, present: ["m1"], missing: [] }],
		verdicts: [
			{
				id: "e6",
				task: "t1",
				outcome: "winner",
				winner: "m1",
				cycle: 1,
				decision: "clean diff",
				packet: "d".repeat(64),
				decisions: [],
			},
		],
		directives: [
			{
				id: "e7",
				target: "m1",
				sequence: 1,
				bytes: 42,
				hash: "a".repeat(64),
				status: "applied",
			},
		],
		grants: [
			{
				entry: "e8",
				member: "m1",
				request: "req-1",
				tool: "bash",
				actionClass: "exec",
				state: "authorized",
			},
		],
		stops: [],
		told: false,
		rights: { read: true, collect: true, control: true },
		runLifecycles: {
			"run-1": { phase: "settled", outcome: "completed", view: "done" },
		},
	};
}

function sampleDeltaEntries(): LedgerViewEntry[] {
	return [
		{
			v: 1,
			epoch: 1,
			seq: 2,
			id: "e2",
			at: "2026-11-28T17:00:02.000Z",
			collective: "c1",
			author: { principal: "host" },
			aud: "all",
			task: "t1",
			body: {
				kind: "attempt.end",
				member: "m1",
				attempt: "e1",
				run: "run-1",
				outcome: "succeeded",
				preview: "internal preview",
				evidence: "ev-bundle-1",
			},
		},
		{
			v: 1,
			epoch: 1,
			seq: 3,
			id: "e3",
			at: "2026-11-28T17:00:03.000Z",
			collective: "c1",
			author: { principal: "member", member: "m1" },
			aud: "all",
			body: { kind: "finding", claim: "peer board finding" },
		},
		{
			v: 1,
			epoch: 1,
			seq: 4,
			id: "e4",
			at: "2026-11-28T17:00:04.000Z",
			collective: "c1",
			author: { principal: "host" },
			aud: "coord",
			restricted: true,
			body: { kind: "collective.close", outcome: "succeeded", manifest: "e".repeat(64) },
		},
		{
			v: 1,
			epoch: 1,
			seq: 5,
			id: "e5",
			at: "2026-11-28T17:00:05.000Z",
			collective: "c1",
			author: { principal: "host" },
			aud: "coord",
			body: {
				kind: "directive",
				target: "m1",
				sequence: 1,
				bytes: 12,
				hash: "b".repeat(64),
			},
		},
	];
}

function harness(options: { surface?: string; withCollectives?: boolean; resync?: boolean } = {}) {
	const requests = new Map<string, (params: unknown) => unknown>();
	const sent: Array<{ method: string; params: unknown }> = [];
	const closeHandlers: Array<() => void> = [];
	let closed = false;
	const transport: AcpJsonRpcPeerTransport = {
		get closed() {
			return closed;
		},
		request: async () => ({}) as never,
		notify: (method, params) => {
			sent.push({ method, params });
		},
		onRequest: (method, handler) => {
			requests.set(method, handler);
			return () => requests.delete(method);
		},
		onNotification: () => () => {},
		onClose: (handler) => {
			closeHandlers.push(handler);
			return () => {};
		},
		close: () => {
			closed = true;
			for (const h of closeHandlers) h();
		},
	};

	const listeners = new Set<(signal: AcpCollectivesSignal) => void>();
	const scopesSeen: AcpCollectivesViewScope[] = [];
	let unsubscribed = 0;

	const collectives: AcpCollectivesProvider | undefined =
		options.withCollectives === false
			? undefined
			: {
					resolveScope: (sessionId, reader) => ({ ledger: sessionId, reader }),
					service: {
						snapshot: (scope): AcpCollectivesSnapshotSource => {
							scopesSeen.push(scope);
							return {
								ledger: scope.ledger,
								cursor: { ledger: scope.ledger, epoch: 1, seq: 7 },
								collectives: [sampleCollective()],
								damage: { [scope.ledger]: "hash chain break at /var/state/agentives/s1/0.seg seq 4" },
							};
						},
						deltas: (scope, _from, _maxBytes): AcpCollectivesDeltasSource => {
							scopesSeen.push(scope);
							if (options.resync) {
								return { resync: true, ledger: scope.ledger, reason: "epoch changed" };
							}
							return {
								resync: false,
								ledger: scope.ledger,
								cursor: { ledger: scope.ledger, epoch: 1, seq: 5 },
								entries: sampleDeltaEntries(),
								more: false,
							};
						},
						subscribe: (scope, listener) => {
							scopesSeen.push(scope);
							listeners.add(listener);
							return () => {
								if (listeners.delete(listener)) unsubscribed += 1;
							};
						},
					},
				};

	const chat: AcpServerChat = {
		submit: async () => {},
		cancel: () => {},
		onEvent: () => () => {},
		isStreaming: () => false,
		getSessionId: () => "s1",
	};

	const done = servePancodeAcpAgent({
		transport,
		chat,
		cwd: process.cwd(),
		...(collectives ? { collectives } : {}),
	});

	const call = async (method: string, params: unknown): Promise<unknown> => {
		const handler = requests.get(method);
		if (!handler) throw new Error(`missing handler: ${method}`);
		return await handler(params);
	};

	return {
		sent,
		listeners,
		scopesSeen,
		unsubscribed: () => unsubscribed,
		call,
		close: () => transport.close(),
		done,
		initialize: () =>
			call("initialize", {
				protocolVersion: 1,
				clientCapabilities: {},
				clientInfo: {
					name: options.surface === "gui" ? "pancode-gui" : "external-acp-client",
					version: "1.0.0",
				},
			}),
		newSession: async (): Promise<string> => {
			const res = (await call("session/new", { cwd: process.cwd(), mcpServers: [] })) as { sessionId: string };
			return res.sessionId;
		},
	};
}

describe("ACP collectives read-only view contract (V3)", () => {
	it("advertises pancode/collectives capability only when a collectives provider is wired", async () => {
		const wired = harness({ surface: "gui", withCollectives: true });
		const initWired = (await wired.initialize()) as {
			agentCapabilities?: { _meta?: Record<string, unknown> };
		};
		const cap = initWired.agentCapabilities?._meta?.[ACP_COLLECTIVES_META_KEY];
		ok(Value.Check(AcpCollectivesCapability, cap));
		strictEqual(cap.version, 1);
		strictEqual(cap.snapshot, ACP_COLLECTIVES_SNAPSHOT_METHOD);
		strictEqual(cap.deltas, ACP_COLLECTIVES_DELTAS_METHOD);
		strictEqual(cap.follow, ACP_COLLECTIVES_FOLLOW_METHOD);
		strictEqual(cap.notification, ACP_COLLECTIVES_UPDATE_NOTIFICATION);
		wired.close();
		await wired.done;

		const unwired = harness({ surface: "gui", withCollectives: false });
		const initUnwired = (await unwired.initialize()) as {
			agentCapabilities?: { _meta?: Record<string, unknown> };
		};
		strictEqual(initUnwired.agentCapabilities?._meta?.[ACP_COLLECTIVES_META_KEY], undefined);
		unwired.close();
		await unwired.done;
	});

	it("returns full operator view for the trusted GUI surface", async () => {
		const h = harness({ surface: "gui" });
		await h.initialize();
		const sessionId = await h.newSession();

		const snap = await h.call(ACP_COLLECTIVES_SNAPSHOT_METHOD, { sessionId });
		ok(Value.Check(AcpCollectivesSnapshot, snap));
		strictEqual(snap.audience, "operator");
		strictEqual(snap.collectives.length, 1);
		const c = snap.collectives[0];
		ok(c);
		deepStrictEqual(c.rights, { read: true, collect: true, control: true });
		strictEqual(c.board.claims.length, 1);
		strictEqual(c.board.findings.length, 1);
		strictEqual(c.verdicts.length, 1);
		strictEqual(c.directives.length, 1);
		strictEqual(c.grants.length, 1);
		deepStrictEqual(c.tasks[0]?.def.writes, ["src/secret-path.ts"]);
		strictEqual(c.attempts[0]?.end?.preview, "sensitive output snippet");
		strictEqual(c.runLifecycles?.["run-1"]?.terminal, true);
		ok(snap.damage?.[sessionId]?.includes("hash chain break"));

		const deltas = await h.call(ACP_COLLECTIVES_DELTAS_METHOD, {
			sessionId,
			cursor: { ledger: sessionId, epoch: 1, seq: 1 },
		});
		ok(Value.Check(AcpCollectivesDeltas, deltas));
		strictEqual(deltas.resync, false);
		strictEqual(deltas.entries.length, 4);

		h.close();
		await h.done;
	});

	it("enforces narrower read-only acp-client projection and redaction for non-GUI ACP clients", async () => {
		const h = harness({ surface: "acp" });
		await h.initialize();
		const sessionId = await h.newSession();

		const snap = await h.call(ACP_COLLECTIVES_SNAPSHOT_METHOD, { sessionId });
		ok(Value.Check(AcpCollectivesSnapshot, snap));
		strictEqual(snap.audience, "acp-client");
		const c = snap.collectives[0];
		ok(c);
		deepStrictEqual(c.rights, { read: true, collect: false, control: false });
		strictEqual(c.board.claims.length, 0);
		strictEqual(c.board.findings.length, 0);
		strictEqual(c.verdicts.length, 0);
		strictEqual(c.directives.length, 0);
		strictEqual(c.grants.length, 0);
		deepStrictEqual(c.tasks[0]?.def.writes, []);
		strictEqual(c.attempts[0]?.end?.preview, undefined);
		strictEqual(c.attempts[0]?.end?.evidence, undefined);
		strictEqual(snap.damage?.[sessionId], "ledger damaged");
		// Flow reader passed to V1 denies restricted flows for external ACP clients.
		strictEqual(h.scopesSeen[0]?.reader.flowAdmits?.("restricted" as never), false);

		const deltas = await h.call(ACP_COLLECTIVES_DELTAS_METHOD, {
			sessionId,
			cursor: { ledger: sessionId, epoch: 1, seq: 1 },
		});
		ok(Value.Check(AcpCollectivesDeltas, deltas));
		strictEqual(deltas.resync, false);
		// Only structural non-restricted entries survive: attempt.end (with preview & evidence stripped).
		strictEqual(deltas.entries.length, 1);
		const deltaBody = deltas.entries[0]?.body as Record<string, unknown> | undefined;
		strictEqual(deltaBody?.kind, "attempt.end");
		strictEqual(deltaBody?.preview, undefined);
		strictEqual(deltaBody?.evidence, undefined);

		h.close();
		await h.done;
	});

	it("returns explicit resync pages from deltas when V1 reports epoch or barrier resync", async () => {
		const h = harness({ surface: "gui", resync: true });
		await h.initialize();
		const sessionId = await h.newSession();

		const deltas = await h.call(ACP_COLLECTIVES_DELTAS_METHOD, {
			sessionId,
			cursor: { ledger: sessionId, epoch: 0, seq: 5 },
		});
		ok(Value.Check(AcpCollectivesDeltas, deltas));
		strictEqual(deltas.resync, true);
		strictEqual(deltas.reason, "epoch changed");

		h.close();
		await h.done;
	});

	it("follows live ledger signals, pushes _pancode/collectives/updated, and unsubscribes on unfollow or close", async () => {
		const h = harness({ surface: "gui" });
		await h.initialize();
		const sessionId = await h.newSession();

		const on = await h.call(ACP_COLLECTIVES_FOLLOW_METHOD, { sessionId, follow: true });
		ok(Value.Check(AcpCollectivesFollowResult, on));
		strictEqual(on.following, true);
		strictEqual(h.listeners.size, 1);

		for (const listener of h.listeners) listener({ ledger: sessionId, seq: 9 });
		const notices = h.sent.filter((frame) => frame.method === ACP_COLLECTIVES_UPDATE_NOTIFICATION);
		strictEqual(notices.length, 1);
		ok(Value.Check(AcpCollectivesUpdateNotification, notices[0]?.params));
		strictEqual(notices[0].params.sessionId, sessionId);
		strictEqual(notices[0].params.ledger, sessionId);
		strictEqual(notices[0].params.seq, 9);

		const off = await h.call(ACP_COLLECTIVES_FOLLOW_METHOD, { sessionId, follow: false });
		ok(Value.Check(AcpCollectivesFollowResult, off));
		strictEqual(off.following, false);
		strictEqual(h.unsubscribed(), 1);
		strictEqual(h.listeners.size, 0);

		// Re-follow and verify transport close disposes the subscription automatically.
		await h.call(ACP_COLLECTIVES_FOLLOW_METHOD, { sessionId, follow: true });
		strictEqual(h.listeners.size, 1);
		h.close();
		await h.done;
		strictEqual(h.unsubscribed(), 2);
		strictEqual(h.listeners.size, 0);
	});

	it("advertises pancode/collectives on the deferred CLI ACP initialize handshake", async () => {
		const child = spawn(process.execPath, ["--import", "tsx", "src/cli/index.ts", "acp"], {
			cwd: process.cwd(),
			stdio: ["pipe", "pipe", "pipe"],
		});
		try {
			const rl = createInterface({ input: child.stdout });
			const reply = new Promise<Record<string, unknown>>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("deferred ACP initialize timed out")), 10_000);
				rl.once("line", (line) => {
					clearTimeout(timer);
					resolve(JSON.parse(line) as Record<string, unknown>);
				});
				child.once("exit", (code) => {
					clearTimeout(timer);
					reject(new Error(`ACP exited before initialize reply (code ${String(code)})`));
				});
			});
			child.stdin.write(
				`${JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: {
						protocolVersion: 1,
						clientCapabilities: {},
						clientInfo: { name: "pancode-gui", version: "1.0.0" },
					},
				})}\n`,
			);
			const response = await reply;
			const result = response.result as { agentCapabilities?: { _meta?: Record<string, unknown> } };
			const cap = result?.agentCapabilities?._meta?.[ACP_COLLECTIVES_META_KEY];
			ok(Value.Check(AcpCollectivesCapability, cap), "deferred pancode acp initialize must advertise pancode/collectives");
			strictEqual(cap.snapshot, ACP_COLLECTIVES_SNAPSHOT_METHOD);
			strictEqual(cap.deltas, ACP_COLLECTIVES_DELTAS_METHOD);
			strictEqual(cap.follow, ACP_COLLECTIVES_FOLLOW_METHOD);
			strictEqual(cap.notification, ACP_COLLECTIVES_UPDATE_NOTIFICATION);
			child.stdin.end();
		} finally {
			child.kill("SIGTERM");
		}
	});

	it("bridges hostLedger appends to bus ledger.appended and wakes collectives followers immediately", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "pancode-acp-col-wake-"));
		const ledgerId = "sess-live-wake";
		const bus = createTelemetryHub();
		const stopBridge = onHostLedgerAppend((ledger, seq) => {
			bus.emit("ledger.appended", { ledger, seq });
		});
		let openLedger: Awaited<ReturnType<typeof hostLedger>> | undefined;
		try {
			const service = createCollectivesViewService({
				root,
				hub: bus,
				liveSource: (id) => (id === ledgerId ? openLedger?.source : undefined),
			});
			const received: Array<{ ledger: string; seq: number }> = [];
			const unsub = service.subscribe({ ledger: ledgerId, reader: { role: "coord" } }, (signal) => received.push(signal), {
				coalesceMs: 0,
			});
			try {
				openLedger = await hostLedger(ledgerId, root);
				openLedger.record({
					collective: "c1",
					body: {
						kind: "collective.open",
						form: "peers",
						audience: "all",
						carry: "none",
						failure: "continue",
						settle: { kind: "all" },
						limits: { workers: 2, writers: 2 },
						origin: "test-wake",
						isolation: "unenforced",
					},
				});
				// Wait one microtask turn for AgentLedger.onAppend -> onHostLedgerAppend -> bus -> subscribe.
				await new Promise<void>((resolve) => queueMicrotask(() => queueMicrotask(resolve)));
				strictEqual(received.length, 1);
				deepStrictEqual(received[0], { ledger: ledgerId, seq: 1 });
				// liveSource must reflect the in-memory entry immediately without waiting for disk flush.
				const snap = service.snapshot({ ledger: ledgerId, reader: { role: "coord" } });
				strictEqual(snap.collectives.length, 1);
				strictEqual(snap.collectives[0]?.id, "c1");
				openLedger.record({
					collective: "c1",
					body: { kind: "collective.close", outcome: "canceled", manifest: "0".repeat(64) },
				});
			} finally {
				unsub();
			}
		} finally {
			stopBridge();
			await releaseHostLedger(ledgerId, root);
			rmSync(root, { recursive: true, force: true });
		}
	});
});
