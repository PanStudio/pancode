// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { servePancodeAcpAgent } from "../../src/acp/server.js";
import type { AcpServerChat } from "../../src/acp/server-options.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import { fakeTransport } from "../harness/acp-fake-transport.js";

const chat: AcpServerChat = {
	submit: async () => {},
	cancel: () => {},
	onEvent: () => () => {},
	isStreaming: () => false,
	getSessionId: () => null,
};

const HEALTH_KINDS = [
	"compaction.ended",
	"context.warning_raised",
	"safety.tool_budget_exceeded",
	"provider.health_changed",
];

function eventsOf(peer: ReturnType<typeof fakeTransport>): Array<Record<string, unknown>> {
	return peer.notifications
		.filter((entry) => entry.method === "_pancode/event")
		.map((entry) => entry.params as Record<string, unknown>);
}

async function openSession(kinds: ReadonlyArray<string>) {
	const bus = createTelemetryHub();
	const peer = fakeTransport();
	const served = servePancodeAcpAgent({ transport: peer.transport, chat, bus, cwd: process.cwd() });
	const init = (await peer.call("initialize", {
		protocolVersion: 1,
		clientCapabilities: { _meta: { "pancode/events": { version: 1, kinds: [...kinds] } } },
	})) as { agentCapabilities: { _meta: Record<string, { kinds: string[] }> } };
	const session = (await peer.call("session/new", { cwd: process.cwd(), mcpServers: [] })) as { sessionId: string };
	return { bus, peer, served, init, sessionId: session.sessionId };
}

describe("contracts/acp forwards the four session-health kinds", () => {
	it("announces all fourteen kinds and keeps each one the engine's own bus channel name", async () => {
		const { peer, served, init } = await openSession(HEALTH_KINDS);
		const announced = init.agentCapabilities._meta["pancode/events"]?.kinds ?? [];
		strictEqual(announced.length, 14);
		ok(announced.includes("job.changed"));
		for (const kind of HEALTH_KINDS) ok(announced.includes(kind), `${kind} is not announced`);
		peer.transport.close();
		strictEqual(await served, 0);
	});

	it("forwards compaction and a context warning with its clearing edge intact", async () => {
		const { bus, peer, served, sessionId } = await openSession(HEALTH_KINDS);
		bus.emit("compaction.ended", { trigger: "threshold", at: Date.now() });
		bus.emit("context.warning_raised", { warning: "Context window is 85% full." });
		bus.emit("context.warning_raised", { warning: null });

		const events = eventsOf(peer);
		strictEqual(events.length, 3);
		strictEqual(events[0]?.kind, "compaction.ended");
		strictEqual(events[0]?.sessionId, sessionId);
		strictEqual(events[0]?.terminal, false);
		// `at` is a producer timestamp the client would only re-stamp on arrival.
		deepStrictEqual(events[0]?.payload, { trigger: "threshold" });
		deepStrictEqual(events[1]?.payload, { warning: "Context window is 85% full." });
		// The clear has to cross as itself, or a client's banner never comes down.
		deepStrictEqual(events[2]?.payload, { warning: null });
		for (const outcome of ["completed", "unchanged", "failed", "cancelled"] as const) {
			bus.emit("compaction.ended", { trigger: "threshold", at: Date.now(), outcome });
			deepStrictEqual(eventsOf(peer).at(-1)?.payload, { trigger: "threshold", outcome });
		}
		peer.transport.close();
		strictEqual(await served, 0);
	});

	it("forwards a dispatch scope notice as its code and message, without the path list", async () => {
		const { bus, peer, served } = await openSession([...HEALTH_KINDS, "run.scope_notice_raised"]);
		const message = '[dispatch scope] intent.write_roots "." names the whole workspace, so it sets no write boundary.';
		bus.emit("run.scope_notice_raised", { code: "write_root_dot_unconfined", level: "warning", message });
		bus.emit("run.scope_notice_raised", {
			code: "inferred_scope_parent_tokens",
			level: "warning",
			agentId: "scout",
			paths: [{ path: "../x", policy: "working-context", provenance: "inferred", source: "task", confidence: "low" }],
			message: "[dispatch scope] a path token was resolved.",
		});
		// A payload that is not a scope notice crosses nothing.
		bus.emit("run.scope_notice_raised", { code: "made_up", level: "warning", message: "x" } as never);
		const events = eventsOf(peer);
		strictEqual(events.length, 2);
		strictEqual(events[0]?.kind, "run.scope_notice_raised");
		deepStrictEqual(events[0]?.payload, { code: "write_root_dot_unconfined", level: "warning", message });
		deepStrictEqual(events[1]?.payload, {
			code: "inferred_scope_parent_tokens",
			level: "warning",
			message: "[dispatch scope] a path token was resolved.",
		});
		peer.transport.close();
		strictEqual(await served, 0);
	});

	it("drops a tool-budget event outside a turn and marks the hard ceiling terminal", async () => {
		const { bus, peer, served } = await openSession(HEALTH_KINDS);
		const budget = { tool: "bash", callsThisTurn: 41, softBudget: 40, hardCeiling: 60, at: Date.now() };
		// No prompt is running here, and the budget it names is per-turn.
		bus.emit("safety.tool_budget_exceeded", { ...budget, interrupted: false });
		strictEqual(eventsOf(peer).length, 0);
		peer.transport.close();
		strictEqual(await served, 0);
	});

	it("keeps provider prose behind and forwards only the health taxonomy", async () => {
		const { bus, peer, served } = await openSession(HEALTH_KINDS);
		bus.emit("provider.health_changed", {
			id: "local-lmstudio",
			status: {
				available: true,
				reason: "",
				health: {
					status: "degraded",
					lastCheckAt: "2026-01-01T00:00:00.000Z",
					lastError: 'HTTP 500: {"key":"sk-must-not-cross"}',
					latencyMs: 812,
				},
			},
		} as never);
		const events = eventsOf(peer);
		strictEqual(events.length, 1);
		deepStrictEqual(events[0]?.payload, {
			connectionId: "local-lmstudio",
			status: "degraded",
			available: true,
			latencyMs: 812,
		});
		ok(!JSON.stringify(events[0]).includes("sk-must-not-cross"));
		bus.emit("provider.health_changed", {
			id: "local-lmstudio",
			status: {
				available: false,
				reason: "",
				health: { status: "unknown", lastCheckAt: null, lastError: null, latencyMs: null },
			},
		} as never);
		deepStrictEqual(eventsOf(peer).at(-1)?.payload, {
			connectionId: "local-lmstudio",
			status: "unknown",
			available: false,
			latencyMs: null,
		});
		peer.transport.close();
		strictEqual(await served, 0);
	});

	it("sends nothing to a client that opted into the dispatch kinds only", async () => {
		const { bus, peer, served } = await openSession(["run.completed"]);
		bus.emit("compaction.ended", { trigger: "threshold", at: Date.now() });
		bus.emit("context.warning_raised", { warning: "close to full" });
		bus.emit("provider.health_changed", {
			id: "t",
			status: {
				available: false,
				reason: "",
				health: { status: "down", lastCheckAt: null, lastError: null, latencyMs: null },
			},
		} as never);
		strictEqual(eventsOf(peer).length, 0);
		peer.transport.close();
		strictEqual(await served, 0);
	});

	it("drops a health event whose identity cannot be represented instead of repairing it", async () => {
		const { bus, peer, served } = await openSession(HEALTH_KINDS);
		bus.emit("compaction.ended", { trigger: "thresh\u0007old", at: Date.now() });
		bus.emit("provider.health_changed", {
			id: "target",
			status: {
				available: true,
				reason: "",
				health: { status: "sideways", lastCheckAt: null, lastError: null, latencyMs: null },
			},
		} as never);
		strictEqual(eventsOf(peer).length, 0);
		peer.transport.close();
		strictEqual(await served, 0);
	});
});

it("forwards bounded failure codes and reasons for withheld and idle workers", async () => {
	const { bus, peer, served } = await openSession(["run.failed"]);
	for (const outcomeCode of ["obligation_unmet", "merge_withheld"] as const) {
		bus.emit("run.failed", {
			runId: outcomeCode,
			agentId: "coder",
			connectionId: "fixture",
			wireModelId: "fixture",
			runtimeId: "fixture",
			runtimeKind: "http",
			requestOrigin: "agent",
			outcome: "failed",
			reason: "failed",
			outcomeCode,
			outcomeDetail: `Host check also fails on base abc; branch preserved. ${"x".repeat(4000)}`,
		});
	}
	const events = eventsOf(peer);
	deepStrictEqual(
		events.map((event) => (event.payload as Record<string, unknown>).outcomeCode),
		["obligation_unmet", "merge_withheld"],
	);
	for (const event of events) {
		const detail = (event.payload as { outcomeDetail: string }).outcomeDetail;
		ok(detail.startsWith("Host check also fails on base abc; branch preserved."));
		ok(Buffer.byteLength(detail) <= 2048);
	}
	peer.transport.close();
	strictEqual(await served, 0);
});

it("puts no progress or start frame on the wire for a run that already ended", async () => {
	const { bus, peer, served } = await openSession(["run.progressed", "run.failed"]);
	const identity = {
		runId: "ended",
		agentId: "coder",
		connectionId: "fixture",
		wireModelId: "fixture",
		runtimeId: "fixture",
		runtimeKind: "http",
		requestOrigin: "agent",
	} as const;
	bus.emit("run.progressed", { ...identity, event: {} } as never);
	bus.emit("run.failed", { ...identity, outcome: "failed", reason: "failed", outcomeCode: null, outcomeDetail: null });
	bus.emit("run.progressed", { ...identity, event: {} } as never);
	deepStrictEqual(
		eventsOf(peer).map((event) => event.kind),
		["run.progressed", "run.failed"],
	);
	peer.transport.close();
	strictEqual(await served, 0);
});

it("forwards a finished run's token facts with their wording, never an unknown run as counted (#434 §11.3)", async () => {
	const { bus, peer, served } = await openSession(["run.completed"]);
	const measured = (value: number) => ({ kind: "measured" as const, value, source: "provider" as const });
	const unknown = { kind: "unknown" as const, reason: "provider-omitted" as const };
	const completed = (runId: string, totalTokens: unknown) =>
		bus.emit("run.completed", {
			runId,
			agentId: "coder",
			connectionId: "fixture",
			wireModelId: "fixture",
			runtimeId: "fixture",
			runtimeKind: "http",
			requestOrigin: "agent",
			outcome: "succeeded",
			outcomeCode: null,
			outcomeDetail: null,
			durationMs: 10,
			spend: { totalTokens, apiCalls: measured(3) },
		} as never);
	completed("whole", measured(1_200));
	completed("partial", unknown);
	deepStrictEqual(
		eventsOf(peer).map((event) => {
			const { totalTokens, tokenDisplay } = event.payload as Record<string, unknown>;
			return { totalTokens, tokenDisplay };
		}),
		[
			{ totalTokens: measured(1_200), tokenDisplay: "1,200" },
			{ totalTokens: unknown, tokenDisplay: "unknown (provider omitted)" },
		],
	);
	peer.transport.close();
	strictEqual(await served, 0);
});

it("sends a runtime notice as session info once per key, with its level (M-32)", async () => {
	const { bus, peer, served, sessionId } = await openSession([]);
	const notice = (connectionId: string, message: string) =>
		bus.emit("runtime.notice_raised", {
			kind: "degraded",
			level: "warning",
			connectionId,
			runtimeId: "llamacpp",
			model: "m",
			message,
		} as never);
	notice("local", "'m' on 'local' is running far below GPU speed.");
	notice("local", "'m' on 'local' is still slow.");
	notice("other", "'m' on 'other' is running far below GPU speed.");
	bus.emit("runtime.notice_raised", { kind: "degraded", level: "warning" } as never);
	const updates = peer.notifications
		.filter((entry) => entry.method === "session/update")
		.map((entry) => entry.params as { sessionId: string; update: Record<string, unknown> });
	deepStrictEqual(updates, [
		{
			sessionId,
			update: {
				sessionUpdate: "session_info_update",
				_meta: {
					"pancode/notice": {
						level: "warning",
						text: "'m' on 'local' is running far below GPU speed.",
						key: "runtime-notice:degraded:local",
					},
				},
			},
		},
		{
			sessionId,
			update: {
				sessionUpdate: "session_info_update",
				_meta: {
					"pancode/notice": {
						level: "warning",
						text: "'m' on 'other' is running far below GPU speed.",
						key: "runtime-notice:degraded:other",
					},
				},
			},
		},
	]);
	peer.transport.close();
	strictEqual(await served, 0);
});

it("drops late old-session events on a new session and still forwards a reloaded session's live run (259)", async () => {
	const bus = createTelemetryHub();
	const peer = fakeTransport();
	const cwd = process.cwd();
	let activeId: string | null = null;
	const created: Array<{ id: string; cwd: string; createdAt: string; endedAt: string | null }> = [];
	const served = servePancodeAcpAgent({
		transport: peer.transport,
		cwd,
		bus,
		chat: { ...chat, resetForSession: () => {} },
		readSessionEntries: () => [],
		buildReplayMessages: () => [],
		session: {
			create: () => {
				const meta = { id: `session-${created.length + 1}`, cwd, createdAt: new Date().toISOString(), endedAt: null };
				created.push(meta);
				activeId = meta.id;
				return meta;
			},
			current: () => created.find((m) => m.id === activeId) ?? null,
			history: () => created,
			leafId: () => null,
			resume: (id: string) => {
				const meta = created.find((m) => m.id === id);
				if (!meta) throw new Error("missing");
				meta.endedAt = null;
				activeId = id;
				return meta;
			},
			checkpoint: async () => {},
			close: async () => {
				const meta = created.find((m) => m.id === activeId);
				if (meta) meta.endedAt = new Date().toISOString();
				activeId = null;
			},
		} as never,
	});
	await peer.call("initialize", {
		protocolVersion: 1,
		clientCapabilities: {
			_meta: {
				"pancode/events": {
					version: 1,
					kinds: ["run.started", "run.progressed", "run.completed", "evidence.assessed", "compaction.ended"],
				},
			},
		},
	});
	const first = (await peer.call("session/new", { cwd, mcpServers: [] })) as { sessionId: string };
	bus.emit("run.started", {
		runId: "r-old",
		agentId: "scout",
		sessionId: first.sessionId,
		requestOrigin: "agent",
		attempt: 1,
	} as never);
	await peer.call("session/close", { sessionId: first.sessionId });
	const second = (await peer.call("session/new", { cwd, mcpServers: [] })) as { sessionId: string };
	const beforeDrop = eventsOf(peer).length;
	const oldCtx = { sessionId: first.sessionId, runId: "r-old", agent: { role: "worker" as const, id: "scout" } };
	bus.emit("run.progressed", { runId: "r-old", agentId: "scout", event: {} } as never);
	bus.emit("evidence.assessed", { runId: "r-old", firstPassSuccess: true, findings: [] } as never, oldCtx);
	strictEqual(eventsOf(peer).length, beforeDrop, "old-session events must not forward under the new session");

	const newCtx = { sessionId: second.sessionId, runId: "r-new", agent: { role: "worker" as const, id: "scout" } };
	bus.emit("compaction.ended", { trigger: "manual", at: Date.now(), outcome: "completed" }, newCtx);
	strictEqual(eventsOf(peer).at(-1)?.kind, "compaction.ended");
	strictEqual(eventsOf(peer).at(-1)?.sessionId, second.sessionId);

	// Reloading session-1 must still deliver r-old's progress, evidence, and terminal frames.
	await peer.call("session/close", { sessionId: second.sessionId });
	await peer.call("session/load", { sessionId: first.sessionId, cwd, mcpServers: [] });
	const beforeReload = eventsOf(peer).length;
	bus.emit("run.progressed", { runId: "r-old", agentId: "scout", event: {} } as never);
	bus.emit("evidence.assessed", { runId: "r-old", firstPassSuccess: true, findings: [] } as never, oldCtx);
	bus.emit(
		"run.completed",
		{
			runId: "r-old",
			agentId: "scout",
			sessionId: first.sessionId,
			outcome: "succeeded",
			spend: { totalTokens: { kind: "unknown", reason: "unobserved" }, calls: { kind: "measured", value: 1 } },
		} as never,
		oldCtx,
	);
	deepStrictEqual(
		eventsOf(peer)
			.slice(beforeReload)
			.map((e) => [e.sessionId, e.kind]),
		[
			[first.sessionId, "run.progressed"],
			[first.sessionId, "evidence.assessed"],
			[first.sessionId, "run.completed"],
		],
	);
	peer.transport.close();
	strictEqual(await served, 0);
});
