// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, rejects, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { type AssistantMessage, createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { ToolNames } from "../../src/core/tool-names.js";
import {
	type ContinuityPersistencePorts,
	HANDOFF_MAX_WINDOW_MS,
} from "../../src/domains/session/continuity/contract.js";
import { resolveContinuityProjection } from "../../src/domains/session/continuity/projection.js";
import { isSessionEntry, type SessionEntry } from "../../src/domains/session/entries.js";
import { createEngineAgent } from "../../src/engine/agent.js";
import type { EngineModel } from "../../src/engine/types.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import {
	ContinuityController,
	type ContinuityReductionHooks,
	isCancelledBeforeReduction,
	selfCompactSiblingRefusal,
} from "../../src/session-control/continuity-controller.js";
import { resolveAgentTools } from "../../src/tools/agent-tools.js";
import { registerAllTools } from "../../src/tools/bootstrap.js";
import { createRegistry } from "../../src/tools/registry.js";

function fixture() {
	let clock = 1_000_000;
	let serial = 0;
	let leaf = "operator";
	let current = true;
	let fits = true;
	let admit = true;
	let flushFails = false;
	const entries: SessionEntry[] = [
		{
			kind: "message",
			turnId: leaf,
			parentTurnId: null,
			timestamp: new Date(clock).toISOString(),
			role: "user",
			payload: { text: "Complete the work." },
		},
	];
	const log: string[] = [];
	let reduction: (hooks: ContinuityReductionHooks) => Promise<void> = async () => {};
	const ports: ContinuityPersistencePorts = {
		append: (entry) => {
			ok(isSessionEntry(entry), `invalid ${entry.kind}`);
			entries.push(entry);
			log.push(entry.kind === "handoffTransaction" ? entry.event.phase : entry.kind);
		},
		readExact: () => ({ status: "unresolved" }),
		flushAppends: () => {
			log.push("flush");
			if (flushFails) throw new Error("fsync failed");
		},
		checkpoint: async () => {
			log.push("checkpoint");
			if (flushFails) throw new Error("checkpoint failed");
		},
		isStateRemoved: () => false,
		isOriginCurrent: () => current,
	};
	const controller = new ContinuityController({
		captureOrigin: () => ({
			sessionId: "session",
			leafTurnId: leaf,
			initiatingTurnId: "operator",
			sourceRevision: "fixture",
			ports,
		}),
		entries: () => entries,
		leaf: () => leaf,
		admitNote: () => admit,
		fits: () => fits,
		inputTokens: () => 300,
		reduce: async (hooks) => reduction(hooks),
		installReplay: () => {
			log.push("replay");
		},
		onCommit: () => log.push("notify"),
		notice: (text) => log.push(text),
		now: () => ++clock,
		id: () => `id-${++serial}`,
	});
	const append = (role: "user" | "assistant" | "tool_result", payload: unknown) => {
		const id = `message-${++serial}`;
		entries.push({
			kind: "message",
			turnId: id,
			parentTurnId: leaf,
			timestamp: new Date(++clock).toISOString(),
			role,
			payload,
		});
		leaf = id;
		return id;
	};
	const receipt = (toolCallId = "call") =>
		append("tool_result", {
			toolCallId,
			toolName: "self_compact",
			isError: false,
			result: { content: [{ type: "text", text: "prepared" }] },
		});
	const fold = () => resolveContinuityProjection({ entries, sessionId: "session", nowMs: clock }).current;
	return {
		controller,
		entries,
		log,
		append,
		receipt,
		fold,
		setReduction: (value: typeof reduction) => {
			reduction = value;
		},
		setCurrent: (value: boolean) => {
			current = value;
		},
		setFits: (value: boolean) => {
			fits = value;
		},
		setAdmit: (value: boolean) => {
			admit = value;
		},
		failFlush: () => {
			flushFails = true;
		},
		advanceClock: (deltaMs: number) => {
			clock += deltaMs;
		},
	};
}

test("three real transaction cycles preserve exact notes, ordering, and original operator identity", async () => {
	const f = fixture();
	for (let cycle = 0; cycle < 3; cycle++) {
		const note = `  Cycle ${cycle}: keep λ and whitespace.\n`;
		await f.controller.request(note, `call-${cycle}`);
		strictEqual(f.fold()?.accepted?.note, note);
		strictEqual(f.controller.admission().block, true);
		f.receipt(`call-${cycle}`);
		strictEqual(await f.controller.settle(), true);
		const admission = f.controller.admission();
		ok(!admission.block && admission.correlationId);
		const response = f.append("assistant", {
			text: "Work complete.",
			stopReason: "stop",
			continuityDeliveryId: admission.correlationId,
		});
		await f.controller.response(response, admission.correlationId);
		strictEqual(f.fold()?.phase, "acknowledged");
		strictEqual(f.fold()?.validated, true);
		strictEqual(f.fold()?.identity?.initiatingTurnId, "operator");
	}
	deepStrictEqual(f.log.slice(0, 10), [
		"prepared",
		"flush",
		"flush",
		"reducing",
		"flush",
		"replay",
		"continuityCommit",
		"checkpoint",
		"notify",
		"replay",
	]);
	strictEqual(f.entries.filter((entry) => entry.kind === "message" && entry.role === "user").length, 1);
});

test("an old successful receipt cannot authorize a reused tool call ID", async () => {
	const f = fixture();
	f.receipt();
	await f.controller.request("Keep this exact note.", "call");
	f.append("tool_result", { toolCallId: "call", toolName: "self_compact", isError: true });
	await rejects(f.controller.settle(), /Matching successful handoff receipt/);
	ok(!f.log.includes("reducing"));
	strictEqual(f.fold()?.phase, "paused");
});

test("a different tool's successful receipt cannot authorize compaction", async () => {
	const f = fixture();
	await f.controller.request("Keep this exact note.", "call");
	f.append("tool_result", { toolCallId: "call", toolName: "read", isError: false });
	await rejects(f.controller.settle(), /Matching successful handoff receipt/);
	ok(!f.log.includes("reducing"));
});

test("summary carries the reserved commit before the checkpoint barrier", async () => {
	const f = fixture();
	f.setReduction(async (hooks) => {
		hooks.beforeSummaryCall();
		const continuity = hooks.checkpointForSummary("summary", 300, 100);
		f.entries.push({
			kind: "compactionSummary",
			turnId: "summary",
			parentTurnId: "operator",
			timestamp: new Date(1_000_010).toISOString(),
			summary: "Prior work",
			tokensBefore: 300,
			tokensAfter: 100,
			firstKeptTurnId: "operator",
			messagesSummarized: 1,
			isSplitTurn: false,
			continuity,
		});
	});
	await f.controller.request("Keep the patch.", "call");
	f.receipt();
	await f.controller.settle();
	strictEqual(f.fold()?.commit?.outcome, "summarized");
	strictEqual(f.fold()?.validated, true);
});

test("no note or floor rejection writes anything", async () => {
	const f = fixture();
	await rejects(f.controller.request(" ", "call"), /Invalid/);
	f.setAdmit(false);
	await rejects(f.controller.request("Retain", "call"), /replay budget/);
	deepStrictEqual(f.log, []);
});

test("unsettled or mismatching receipt never starts reduction", async () => {
	const f = fixture();
	await f.controller.request("Retain", "call");
	f.receipt("another-call");
	await rejects(f.controller.settle(), /receipt/);
	strictEqual(f.log.includes("reducing"), false);
	strictEqual(f.fold()?.phase, "paused");
});

test("a barrier failure cannot grant delivery or commit notification", async () => {
	const f = fixture();
	await f.controller.request("Retain", "call");
	f.receipt();
	f.failFlush();
	await rejects(f.controller.settle(), /durability/);
	strictEqual(f.log.includes("notify"), false);
	strictEqual(f.log.includes("delivered"), false);
});

test("third summary invocation in a spent attempt is refused; operator recovery spends the next attempt", async () => {
	const f = fixture();
	f.setReduction(async (hooks) => {
		hooks.beforeSummaryCall();
		hooks.beforeSummaryCall();
		hooks.beforeSummaryCall();
	});
	await f.controller.request("Retain", "call");
	f.receipt();
	await rejects(f.controller.settle(), /invocation limit/);
	strictEqual(f.fold()?.attemptsSpent, 1);
	const identity = f.fold()?.identity;
	ok(identity);
	f.setReduction(async () => {});
	await f.controller.recover(identity.handoffId, "reduce");
	strictEqual(f.fold()?.attemptsSpent, 2);
	strictEqual(f.fold()?.phase, "delivered");
	deepStrictEqual(f.fold()?.identity, identity);
});

test("a final response after additional tool rounds acknowledges only its correlated delivery", async () => {
	const f = fixture();
	await f.controller.request("Retain", "call");
	f.receipt();
	await f.controller.settle();
	const admission = f.controller.admission();
	ok(!admission.block && admission.correlationId);
	const intermediate = f.append("assistant", {
		text: "Checking",
		stopReason: "toolUse",
		continuityDeliveryId: admission.correlationId,
	});
	await f.controller.response(intermediate, admission.correlationId);
	strictEqual(f.fold()?.phase, "delivered");
	f.append("tool_result", { toolCallId: "read", isError: false });
	const terminal = f.append("assistant", {
		text: "Verified.",
		stopReason: "stop",
		continuityDeliveryId: admission.correlationId,
	});
	await f.controller.response(terminal, "wrong");
	strictEqual(f.fold()?.phase, "delivered");
	await f.controller.response(terminal, admission.correlationId);
	strictEqual(f.fold()?.phase, "acknowledged");
});

test("cancelled and changed-origin leases cannot invoke the provider", async () => {
	for (const cancel of [true, false]) {
		const f = fixture();
		await f.controller.request("Retain", "call");
		f.receipt();
		await f.controller.settle();
		if (cancel) f.controller.cancel();
		else f.setCurrent(false);
		const admission = f.controller.admission();
		ok(admission.block);
		match(admission.reason, /cancelled|ownership/);
		await f.controller.pause();
		strictEqual(f.log.includes("acknowledged"), false);
	}
});

test("registered native tool completes three engine-driven handoffs through awaited receipts and correlated responses", async () => {
	const f = fixture();
	const registry = createRegistry({ safety: createWorkerSafety({ cwd: process.cwd() }) });
	const registration = registerAllTools(registry, {
		mcpCapabilities: false,
		requestSelfCompact: (note, id, signal) => f.controller.request(note, id, signal),
	});
	const model: EngineModel = {
		id: "fixture",
		name: "fixture",
		api: "openai-completions",
		provider: "fixture",
		baseUrl: "https://fixture.invalid",
		reasoning: false,
		input: ["text"],
		contextWindow: 32768,
		maxTokens: 2048,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	let invocation = 0;
	const handle = createEngineAgent({
		initialState: {
			model,
			thinkingLevel: "off",
			tools: resolveAgentTools({ registry, allowedTools: [ToolNames.SelfCompact] }),
		},
		beforeStreamRequest: () => f.controller.admission(),
		prepareNextTurnWithContext: async (_completed, signal) => {
			await f.controller.settle(signal);
			return undefined;
		},
		transcriptStreamFn() {
			const checkpoint = invocation++ % 2 === 0;
			const message: AssistantMessage = {
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				timestamp: Date.now(),
				stopReason: checkpoint ? "toolUse" : "stop",
				content: checkpoint
					? [
							{
								type: "toolCall",
								id: `native-${invocation}`,
								name: "gateway",
								arguments: {
									op: "call",
									capability: "self_compact",
									args: { note_to_self: `Keep exact native cycle ${invocation}.` },
								},
							},
						]
					: [{ type: "text", text: "Completed the slice." }],
				usage: {
					input: 100,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 110,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "done", reason: checkpoint ? "toolUse" : "stop", message });
			return stream;
		},
	});
	handle.agent.subscribe(async (event) => {
		if (event.type === "tool_execution_end") {
			strictEqual(event.isError, false);
			await Promise.resolve();
			f.append("tool_result", {
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				isError: event.isError,
				result: event.result,
			});
		}
		if (event.type === "message_end" && event.message.role === "assistant") {
			const correlationId = handle.requestCorrelationId(event.message);
			const id = f.append("assistant", {
				text: event.message.content
					.filter((block) => block.type === "text")
					.map((block) => block.text)
					.join(""),
				content: event.message.content,
				stopReason: event.message.stopReason,
				...(correlationId ? { continuityDeliveryId: correlationId } : {}),
			});
			await f.controller.response(id, correlationId);
		}
	});
	try {
		for (let cycle = 0; cycle < 3; cycle++) {
			await handle.agent.prompt(`Continue slice ${cycle}`);
			strictEqual(f.fold()?.phase, "acknowledged");
			strictEqual(f.fold()?.validated, true);
		}
		strictEqual(invocation, 6);
	} finally {
		await registration.close();
	}
});

test("a self_compact beside a read is refused alone while the read runs, so the batch costs no round", async () => {
	const f = fixture();
	const registry = createRegistry({ safety: createWorkerSafety({ cwd: process.cwd() }) });
	const registration = registerAllTools(registry, {
		mcpCapabilities: false,
		requestSelfCompact: (note, id, signal) => f.controller.request(note, id, signal),
	});
	const model: EngineModel = {
		id: "fixture",
		name: "fixture",
		api: "openai-completions",
		provider: "fixture",
		baseUrl: "https://fixture.invalid",
		reasoning: false,
		input: ["text"],
		contextWindow: 32768,
		maxTokens: 2048,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	let invocation = 0;
	const ended = new Map<string, { isError: boolean; text: string }>();
	const handle = createEngineAgent({
		initialState: {
			model,
			thinkingLevel: "off",
			tools: resolveAgentTools({ registry, allowedTools: [ToolNames.SelfCompact, ToolNames.Read] }),
		},
		beforeToolCall: async ({ assistantMessage, toolCall }) => selfCompactSiblingRefusal(toolCall, assistantMessage),
		transcriptStreamFn() {
			const batch = invocation++ === 0;
			const message: AssistantMessage = {
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				timestamp: Date.now(),
				stopReason: batch ? "toolUse" : "stop",
				content: batch
					? [
							{ type: "toolCall", id: "read-1", name: ToolNames.Read, arguments: { path: "package.json" } },
							{
								type: "toolCall",
								id: "compact-1",
								name: "gateway",
								arguments: { op: "call", capability: "self_compact", args: { note_to_self: "Keep the slice." } },
							},
						]
					: [{ type: "text", text: "Done." }],
				usage: {
					input: 100,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 110,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "done", reason: batch ? "toolUse" : "stop", message });
			return stream;
		},
	});
	handle.agent.subscribe((event) => {
		if (event.type !== "tool_execution_end") return;
		const content = (event.result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
		ended.set(event.toolCallId, { isError: event.isError, text: content.map((block) => block.text ?? "").join("") });
	});
	try {
		await handle.agent.prompt("Read the manifest and compact.");
		strictEqual(ended.get("read-1")?.isError, false, "the sibling read runs");
		match(ended.get("read-1")?.text ?? "", /pancode/);
		strictEqual(ended.get("compact-1")?.isError, true);
		match(ended.get("compact-1")?.text ?? "", /self_compact must be called alone: it did not run/);
		deepStrictEqual(f.log, [], "no handoff was prepared");
		strictEqual(invocation, 2);
	} finally {
		await registration.close();
	}
});
test("terminal-tool completion and in-run queued steering acknowledge a delivered handoff while recovery refusals name id and command (252)", async () => {
	// 1. A turn ended via a terminal tool (e.g. finish: empty text, terminalToolResult: true) acknowledges on response()
	//    and on pause() at agent_end, unblocking subsequent self_compact calls.
	const f1 = fixture();
	await f1.controller.request("Keep after finish.", "call-1");
	f1.receipt("call-1");
	await f1.controller.settle();
	const adm1 = f1.controller.admission();
	ok(!adm1.block && adm1.correlationId);
	strictEqual(f1.controller.activeDeliveryId(), adm1.correlationId);
	f1.append("assistant", { text: "Running tool", stopReason: "toolUse", continuityDeliveryId: adm1.correlationId });
	f1.append("tool_result", { toolCallId: "fin-1", toolName: "finish", isError: false });
	const terminalToolTurn = f1.append("assistant", {
		text: "",
		stopReason: "stop",
		terminalToolResult: true,
		toolCallId: "fin-1",
		toolName: "finish",
		continuityDeliveryId: adm1.correlationId,
	});
	// Even if agent_end calls pause() before response(), a delivered handoff with a matching terminal response resolves to acknowledged.
	await f1.controller.pause();
	strictEqual(f1.fold()?.phase, "acknowledged");
	strictEqual(f1.fold()?.validated, true);
	const ackEvent = f1.fold()?.state?.event;
	strictEqual(ackEvent?.phase === "acknowledged" ? ackEvent.terminalResponseEntryId : null, terminalToolTurn);
	await f1.controller.request("Second cycle after finish.", "call-2");
	strictEqual(f1.fold()?.phase, "prepared");

	// 2. An in-run queued steer stays within the delivered continuation so its terminal response acknowledges;
	//    a new top-level operator user turn (no queued field) still ends delivery authority.
	const f2 = fixture();
	await f2.controller.request("Keep across steer.", "call-s1");
	f2.receipt("call-s1");
	await f2.controller.settle();
	const adm2 = f2.controller.admission();
	ok(!adm2.block && adm2.correlationId);
	f2.append("assistant", { text: "Checking", stopReason: "toolUse", continuityDeliveryId: adm2.correlationId });
	f2.append("tool_result", { toolCallId: "bash-1", toolName: "bash", isError: false });
	f2.append("user", { text: "also check foo", queued: "steer" });
	const steeredFinal = f2.append("assistant", {
		text: "Checked foo as well.",
		stopReason: "stop",
		continuityDeliveryId: adm2.correlationId,
	});
	await f2.controller.response(steeredFinal, adm2.correlationId);
	strictEqual(f2.fold()?.phase, "acknowledged");
	strictEqual(f2.fold()?.validated, true);

	// Top-level user turn (not queued) breaks authority and leaves the delivery unacknowledged.
	const f3 = fixture();
	await f3.controller.request("Top-level breaks delivery.", "call-t1");
	f3.receipt("call-t1");
	await f3.controller.settle();
	const adm3 = f3.controller.admission();
	ok(!adm3.block && adm3.correlationId);
	f3.append("user", { text: "brand new prompt" });
	const unrelated = f3.append("assistant", {
		text: "Answering new prompt.",
		stopReason: "stop",
		continuityDeliveryId: adm3.correlationId,
	});
	await f3.controller.response(unrelated, adm3.correlationId);
	strictEqual(f3.fold()?.phase, "delivered");

	// 3. Genuine recovery refusal names the handoff id and exact /context recover <id> reduce|deliver command;
	//    pre-delivery operator cancellation (0 attempts) does not block later handoffs (254).
	const idDelivered = f3.fold()?.identity?.handoffId;
	ok(idDelivered);
	await f3.controller.pause();
	strictEqual(f3.fold()?.phase, "paused");
	await rejects(
		f3.controller.request("Blocked after delivery pause.", "call-t2"),
		new RegExp(`${idDelivered}.*/context recover ${idDelivered} deliver`),
	);

	const f4 = fixture();
	await f4.controller.request("Cancelled before reduce.", "call-r1");
	await f4.controller.pause();
	strictEqual(isCancelledBeforeReduction(f4.fold()), true);
	await f4.controller.request("Fresh handoff after pre-delivery cancel.", "call-r2");
	strictEqual(f4.fold()?.phase, "prepared");

	// Failed reduction (attemptsSpent >= 1) still blocks naming `reduce`, and exhausted attempts name no command.
	const f5 = fixture();
	f5.setReduction(async () => {
		throw new Error("summary failed");
	});
	await f5.controller.request("Fail reduction.", "call-e1");
	f5.receipt("call-e1");
	await rejects(f5.controller.settle(), /summary failed/);
	const idFailed = f5.fold()?.identity?.handoffId;
	ok(idFailed);
	strictEqual(isCancelledBeforeReduction(f5.fold()), false);
	await rejects(
		f5.controller.request("Blocked after 1st reduction failure.", "call-e2"),
		new RegExp(`${idFailed}.*/context recover ${idFailed} reduce`),
	);
	await rejects(f5.controller.recover(idFailed, "reduce"), /summary failed/);
	await rejects(f5.controller.request("Blocked after attempts exhausted.", "call-e3"), (err: unknown) => {
		const msg = err instanceof Error ? err.message : String(err);
		return msg.includes(idFailed) && !msg.includes("/context recover") && /no recovery action remains/i.test(msg);
	});
});

test("tool-only continuation survives past 900 s while unanswered delivery still expires (254)", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = fixture();
	await f.controller.request("Long tool continuation.", "call-long-1");
	f.receipt("call-long-1");
	await f.controller.settle();
	const adm = f.controller.admission();
	ok(!adm.block && adm.correlationId);
	const toolTurn = f.append("assistant", {
		text: "Building",
		stopReason: "toolUse",
		continuityDeliveryId: adm.correlationId,
	});
	await f.controller.response(toolTurn, adm.correlationId);
	f.advanceClock(HANDOFF_MAX_WINDOW_MS + 60_000);
	t.mock.timers.tick(HANDOFF_MAX_WINDOW_MS + 60_000);
	deepStrictEqual(f.controller.admission(), { block: false, correlationId: adm.correlationId });
	const finalLate = f.append("assistant", {
		text: "Done.",
		stopReason: "stop",
		continuityDeliveryId: adm.correlationId,
	});
	await f.controller.response(finalLate, adm.correlationId);
	strictEqual(f.fold()?.phase, "acknowledged");

	const hung = fixture();
	await hung.controller.request("Hung delivery.", "call-hung-1");
	hung.receipt("call-hung-1");
	await hung.controller.settle();
	hung.advanceClock(HANDOFF_MAX_WINDOW_MS + 1_000);
	t.mock.timers.tick(HANDOFF_MAX_WINDOW_MS + 1_000);
	const hungAdm = hung.controller.admission();
	strictEqual(hungAdm.block, true);
	match(hungAdm.block ? hungAdm.reason : "", /deadline expired/i);
});
