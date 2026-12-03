// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, match, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { Type } from "typebox";
import { runHeadlessMainAgent } from "../../src/cli/modes/print.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { asRecord } from "../../src/core/type-guards.js";
import {
	EMPTY_CAPABILITIES,
	type ProvidersContract,
	type RuntimeDescriptor,
} from "../../src/domains/providers/index.js";
import litellm from "../../src/domains/providers/runtimes/protocol/litellm.js";
import { createSessionBundle } from "../../src/domains/session/extension.js";
import { isSessionEntry, isSessionHeader, type SessionEntry } from "../../src/domains/session/index.js";
import { callSettlementFromMessage } from "../../src/domains/telemetry/call-facts.js";
import type { TelemetryView } from "../../src/domains/telemetry/contract.js";
import { createEngineAgent } from "../../src/engine/agent.js";
import { openAICompletionsApiProvider } from "../../src/engine/apis/openai-completions.js";
import { readSessionFileEntries, sessionPaths } from "../../src/engine/session.js";
import { stripTerminalSequences } from "../../src/engine/tui.js";
import type { Model } from "../../src/engine/types.js";
import { createChatPanel } from "../../src/interactive/chat-panel.js";
import { rehydrateChatPanelFromTurns } from "../../src/interactive/chat-renderer.js";
import { renderSessionHtml } from "../../src/interactive/export-html/index.js";
import { expandInteractiveSubmitAsync } from "../../src/interactive/interactive-deps.js";
import { createSessionFileRecorder } from "../../src/interactive/session-file.js";
import { lastTurnSummaryFromLedger } from "../../src/interactive/session-last-turn.js";
import { buildSummary, emptyRunTally, foldMessageIntoRunTally } from "../../src/interactive/status/summary.js";
import { GLYPH, pancodeTheme } from "../../src/interactive/theme/index.js";
import { estimatedUsageForInterruptedTurn } from "../../src/session-control/chat-loop/messages.js";
import { type ChatLoopEvent, createChatLoop } from "../../src/session-control/chat-loop.js";
import { buildModelReplayAgentMessagesFromTurns } from "../../src/session-control/model-session-replay.js";
import { createRegistry } from "../../src/tools/registry.js";
import type { VisionSidecar } from "../../src/tools/vision-sidecar.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { readRunJournal } from "../harness/run-journal.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";
import { telemetryCall, telemetryViewOf } from "../harness/telemetry-view.js";

const PARTIAL = "[PanCode] CANCEL_PARTIAL_ONCE";
const THOUGHT = "CANCEL_THINKING_ONCE";
const SKILL_REQUEST = { name: "context-handoff", args: "", source: "slash-command", installed: true } as const;
const connection = { id: "cancellation-fixture", runtime: "litellm", url: "http://fixture.invalid:4000" };
const model = litellm.synthesizeModel(connection, "unknown-cancellation-model", null) as Model<"openai-completions">;
model.reasoning = true;
const capabilities = {
	...EMPTY_CAPABILITIES,
	chat: true,
	tools: false,
	reasoning: true,
	contextWindow: 131072,
	maxTokens: 4096,
};
type WireMode =
	| "partial"
	| "thinking"
	| "empty"
	| "success"
	| "failure"
	| "tool"
	| "guard"
	| "repeat"
	| "flood"
	| "truncated"
	| "loop"
	| "overthink"
	| "overthink-always";
const LOOP =
	"I should check the outline record first. The outline has seven sections. Let me read it again to be sure. ";

// Only the HTTP transport is deterministic. pi's SSE decoder, provider adapter,
// engine Agent, chat event pipeline, renderer and session writer are real.
function transport(mode: WireMode) {
	let calls = 0;
	let aborted = 0;
	const requestBodies: string[] = [];
	const fetch: typeof globalThis.fetch = async (_input, init) => {
		calls += 1;
		requestBodies.push(String(init?.body ?? ""));
		if (mode === "failure")
			return new Response(
				JSON.stringify({ error: { message: "Request aborted by upstream deployment: HTTP 503", type: "server_error" } }),
				{ status: 503, headers: { "content-type": "application/json" } },
			);
		const signal = init?.signal;
		const encoder = new TextEncoder();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				const send = (delta: Record<string, unknown>, finish_reason: string | null = null) =>
					controller.enqueue(
						encoder.encode(
							`data: ${JSON.stringify({ id: "fixture-completion", object: "chat.completion.chunk", model: model.id, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
						),
					);
				const finish = (reason: string) => {
					send({}, reason);
					controller.enqueue(encoder.encode("data: [DONE]\n\n"));
					controller.close();
				};
				const toolDelta = (index: number, id: string, name: string, args: string) => ({
					...(index === 0 ? { role: "assistant" } : {}),
					tool_calls: [{ index, id, type: "function", function: { name, arguments: args } }],
				});
				if (mode === "truncated" && calls === 1) {
					// The output cap cuts off a response of three distinct calls; none may run.
					for (let index = 0; index < 3; index++) send(toolDelta(index, `cut-${index}`, "read", `{"path":"f${index}"}`));
					finish("length");
					return;
				}
				if (mode === "overthink-always" || (mode === "overthink" && calls === 1)) {
					// The output cap runs out mid-deliberation: reasoning, then a length stop with no answer or call.
					send({ role: "assistant", reasoning_content: THOUGHT });
					finish("length");
					return;
				}
				if (
					mode === "success" ||
					mode === "overthink" ||
					(mode === "tool" && calls === 1) ||
					((mode === "repeat" || mode === "flood" || mode === "truncated") && calls > 1)
				) {
					send(mode === "tool" ? toolDelta(0, "cancel-tool", "read", "{}") : { role: "assistant", content: "PONG" });
					finish(mode === "tool" ? "tool_calls" : "stop");
					return;
				}
				const abort = () => {
					aborted += 1;
					controller.error(new DOMException("The operation was aborted", "AbortError"));
				};
				if (signal?.aborted) {
					abort();
					return;
				}
				signal?.addEventListener("abort", abort, { once: true });
				if (mode === "flood") {
					// One response that keeps issuing the same write and never ends; only an abort stops it.
					const args = JSON.stringify({ path: "src/format.ts", content: "export const format = (value) => value;\n" });
					for (let index = 0; index < 40; index++) send(toolDelta(index, `flood-${index}`, "write", args));
					return;
				}
				if (mode === "repeat" || mode === "loop") {
					// Reasoning that cycles three sentences and never ends; only an abort stops it.
					for (let chunk = 0; chunk < 60; chunk++)
						send({ ...(chunk === 0 ? { role: "assistant" } : {}), reasoning_content: LOOP });
					return;
				}
				if (mode === "guard") {
					send(toolDelta(0, "guard-tool", "read", JSON.stringify({ content: "x".repeat(2 * 1024 * 1024) })));
					return;
				}
				send({
					role: "assistant",
					...(mode === "partial" ? { content: PARTIAL } : mode === "thinking" ? { reasoning_content: THOUGHT } : {}),
				});
			},
		});
		return new Response(body, { headers: { "content-type": "text/event-stream" } });
	};
	return { fetch, calls: () => calls, aborted: () => aborted, requestBodies: () => requestBodies };
}

for (const api of ["stream", "streamSimple"] as const) {
	it(`${api} preserves partial content and structured cancellation without route-failure advice`, {
		timeout: 10_000,
	}, async () => {
		const wire = transport("partial");
		const abort = new AbortController();
		const stream = openAICompletionsApiProvider[api](
			model,
			{ messages: [{ role: "user", content: "start", timestamp: 0 }] },
			{ apiKey: "fixture", signal: abort.signal, fetch: wire.fetch },
		);
		for await (const event of stream) if (event.type === "text_delta") abort.abort();
		const result = await stream.result();
		strictEqual(result.stopReason, "aborted");
		strictEqual(
			result.content
				.filter((block) => block.type === "text")
				.map((block) => block.text)
				.join(""),
			PARTIAL,
		);
		doesNotMatch(result.errorMessage ?? "", /LiteLLM route|\/model|failed/iu);
		strictEqual(wire.calls(), 1);
		strictEqual(wire.aborted(), 1);
	});
}

it("a genuine LiteLLM failure keeps route advice even when upstream prose says aborted", {
	timeout: 10_000,
}, async () => {
	const wire = transport("failure");
	const result = await openAICompletionsApiProvider
		.streamSimple(
			model,
			{ messages: [{ role: "user", content: "start", timestamp: 0 }] },
			{ apiKey: "fixture", fetch: wire.fetch },
		)
		.result();
	strictEqual(result.stopReason, "error");
	match(result.errorMessage ?? "", /LiteLLM route.*failed/su);
	match(result.errorMessage ?? "", /Request aborted by upstream deployment/u);
	strictEqual(wire.calls(), 1, "no hidden provider retry");
});

it("an already-aborted provider request remains cancellation", { timeout: 10_000 }, async () => {
	const abort = new AbortController();
	abort.abort();
	const wire = transport("empty");
	const result = await openAICompletionsApiProvider
		.streamSimple(
			model,
			{ messages: [{ role: "user", content: "start", timestamp: 0 }] },
			{ apiKey: "fixture", signal: abort.signal, fetch: wire.fetch },
		)
		.result();
	strictEqual(result.stopReason, "aborted");
	doesNotMatch(result.errorMessage ?? "", /LiteLLM route|\/model/u);
});

let env: IsolatedPancodeEnv;
let previousCwd: string;
const closeFixtures: Array<() => Promise<void>> = [];
beforeEach(async () => {
	env = await isolatePancodeEnv("dog-cancel-");
	previousCwd = process.cwd();
	const project = join(env.dir, "project");
	mkdirSync(project);
	process.chdir(project);
});
afterEach(async () => {
	try {
		for (const close of closeFixtures.splice(0).reverse()) await close();
	} finally {
		process.chdir(previousCwd);
		env.restore();
	}
});

function readFixtureEntries(path: string): SessionEntry[] {
	const entries: SessionEntry[] = [];
	for (const entry of readSessionFileEntries(path)) {
		if (isSessionHeader(entry)) continue;
		ok(isSessionEntry(entry), "fixture ledger must contain valid SessionEntry records");
		entries.push(entry);
	}
	return entries;
}

function fixture(
	initialMode: WireMode,
	visionSidecar?: VisionSidecar,
	visionCapable = false,
	refuseHandoffSkill?: (inlinedPaths: ReadonlyArray<string>) => string | null,
	labelReferencedPaths?: (paths: ReadonlyArray<string>) => void,
) {
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.chat.prewarm = false;
	settings.chat.connection = connection.id;
	settings.chat.model = model.id;
	// "high" on this on/off route runs as "low"; the recovery notice names the level the operator chose (RV-2).
	settings.chat.thinkingLevel =
		initialMode === "overthink" || initialMode === "loop" ? "high" : initialMode === "overthink-always" ? "low" : "off";
	settings.connections = [{ ...connection, defaultModel: model.id }];
	if (visionCapable && settings.connections[0]) settings.connections[0].capabilities = { vision: true };
	const runtime: RuntimeDescriptor = {
		...litellm,
		auth: "none",
		defaultCapabilities: {
			...capabilities,
			tools: initialMode === "tool" || initialMode === "guard" || initialMode === "truncated",
			vision: visionCapable,
		},
		synthesizeModel: () => ({
			...model,
			input: visionCapable ? ["text", "image"] : ["text"],
			contextWindow: 131072,
			maxTokens: 4096,
		}),
	};
	const context = dispatchStubContext({ settings, runtime });
	const session = createSessionBundle(context).contract;
	const safety = context.getContract("safety");
	ok(safety);
	const registry = createRegistry({ safety, autonomy: () => "yolo" });
	let toolStarted!: () => void;
	const toolRunning = new Promise<void>((resolve) => {
		toolStarted = resolve;
	});
	registry.register({
		name: ToolNames.Read,
		description: "Wait for fixture cancellation",
		parameters: Type.Object({}),
		baseActionClass: "read",
		async run(_args, options) {
			toolStarted();
			await new Promise<void>((resolve) => {
				if (options?.signal?.aborted) resolve();
				else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return { kind: "error", message: "Fixture tool cancelled" };
		},
	});
	let wire = transport(initialMode);
	const events: ChatLoopEvent[] = [];
	const audit: unknown[] = [];
	context.bus.subscribe("turn.aborted", (event) => {
		audit.push(event);
	});
	// The fixture runs without telemetry; a test that reads the receipt's spend supplies the read model's view.
	let telemetry: TelemetryView | null = null;
	const panel = createChatPanel({ getOutputStyle: () => "detailed", getTelemetry: () => telemetry });
	const loop = createChatLoop({
		getSettings: () => settings,
		...(visionSidecar ? { visionSidecar } : {}),
		...(refuseHandoffSkill ? { refuseHandoffSkill } : {}),
		...(labelReferencedPaths ? { labelReferencedPaths } : {}),
		providers: context.getContract("providers") as ProvidersContract,
		knownConnections: () => new Set([connection.id]),
		session,
		...(initialMode === "tool" || initialMode === "guard" ? { toolRegistry: registry } : {}),
		bus: context.bus,
		readSessionEntries: () => {
			const meta = session.current();
			return meta ? readFixtureEntries(sessionPaths(meta).current) : [];
		},
		createAgent: (options) =>
			createEngineAgent({
				...options,
				streamFn: (requestModel, requestContext, requestOptions) =>
					openAICompletionsApiProvider.streamSimple(requestModel as Model<"openai-completions">, requestContext, {
						...requestOptions,
						apiKey: "fixture",
						fetch: (...args) => wire.fetch(...args),
					}),
			}),
	});
	loop.onEvent((event) => {
		events.push(event);
		panel.applyEvent(event);
	});
	closeFixtures.push(async () => {
		loop.dispose();
		await loop.whenSettled();
		await session.close();
	});
	return {
		loop,
		panel,
		session,
		events,
		audit,
		toolRunning,
		wire: () => wire,
		setTelemetry(view: TelemetryView) {
			telemetry = view;
		},
		next() {
			wire = transport("success");
		},
		entries() {
			const meta = session.current();
			ok(meta);
			return readFixtureEntries(sessionPaths(meta).current);
		},
	};
}

type Fixture = ReturnType<typeof fixture>;

async function runHeadlessText(f: Fixture) {
	const stderr: string[] = [];
	const write = process.stderr.write;
	process.stderr.write = ((chunk: string | Uint8Array) => {
		stderr.push(String(chunk));
		return true;
	}) as typeof process.stderr.write;
	try {
		const code = await runHeadlessMainAgent(f.loop, {
			prompt: "Advance the paper.",
			mode: "text",
			shutdown: { onDrain() {}, getExitCode: () => 0, isShuttingDown: () => false },
		});
		return { code, stderr: stderr.join("") };
	} finally {
		process.stderr.write = write;
	}
}

function assistantsIn(f: Fixture) {
	return f.entries().filter((entry) => entry.kind === "message" && entry.role === "assistant");
}

async function cancelStreaming(f: Fixture, mode: "partial" | "thinking" | "empty", cancel = () => f.loop.cancel()) {
	const started = new Promise<void>((resolve) =>
		f.loop.onEvent((event) => {
			if (
				(mode === "partial" && event.type === "text_delta") ||
				(mode === "thinking" && event.type === "thinking_delta") ||
				(mode === "empty" && event.type === "message_start" && event.message.role === "assistant")
			)
				resolve();
		}),
	);
	const pending = f.loop.submit("Start streaming");
	await started;
	cancel();
	await pending;
}

function onlyAssistant(f: Fixture) {
	const assistants = assistantsIn(f);
	strictEqual(assistants.length, 1, JSON.stringify(assistants));
	const assistant = assistants[0];
	ok(assistant?.kind === "message");
	return assistant;
}

function exactlyOnce(text: string, token: string, surface: string) {
	strictEqual(text.split(token).length - 1, 1, `${surface}: ${text}`);
}

function agentEnd(f: Fixture) {
	const end = f.events.filter((event) => event.type === "agent_end").at(-1);
	ok(end?.type === "agent_end");
	return end;
}

function completedSummary(f: Fixture) {
	return buildSummary({
		startedAt: 1,
		endedAt: 2,
		modelId: model.id,
		connectionId: connection.id,
		messages: agentEnd(f).messages,
		watchdogPeak: 0,
		cancelled: false,
	});
}

function renderedPanel(panel: Fixture["panel"]) {
	return panel.render(120).map(stripTerminalSequences).join("\n");
}

function replayPanel(entries: SessionEntry[], view?: TelemetryView) {
	const panel = createChatPanel({ getOutputStyle: () => "detailed", ...(view ? { getTelemetry: () => view } : {}) });
	rehydrateChatPanelFromTurns(panel, entries);
	return panel;
}

it("the screen window's clock starts when the operator speaks, over the live messages", {
	timeout: 10_000,
}, async () => {
	const h = fixture("success");
	const before = Date.now();
	await h.loop.submit("Read the page.");
	const window = h.loop.screenWindow();
	ok(window);
	ok(window.since >= before);
	ok(window.messages.some((message) => message.role === "user"));
});

for (const mode of ["partial", "thinking", "empty"] as const) {
	it(`${mode} cancellation closes once and remains usable live, after resume, and in export`, {
		timeout: 15_000,
	}, async () => {
		const f = fixture(mode);
		await cancelStreaming(f, mode);
		const assistant = onlyAssistant(f);
		const payload = asRecord(assistant.payload);
		ok(payload);
		strictEqual(payload.stopReason, "aborted");
		const usage = asRecord(payload.usage);
		ok(usage);
		for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"]) strictEqual(usage[key], 0);
		// The ledger is the conversation record; the journal owns the call's accounting and estimate (#434 §5.3).
		strictEqual(payload.callAccounting, undefined);
		strictEqual(payload.estimatedUsage, undefined);
		// The estimate goes to call.settled as interruptedEstimate and never rides on the live message (#434).
		const ended = agentEnd(f);
		const sent = ended.messages.filter((message) => message.role === "assistant");
		strictEqual(sent.length, 1);
		strictEqual((sent[0] as unknown as Record<string, unknown>).estimatedUsage, undefined);
		const serialized = JSON.stringify(assistant);
		doesNotMatch(serialized, /LiteLLM route|\/model/u);
		if (mode === "partial") ok(serialized.includes(PARTIAL));
		if (mode === "thinking") match(serialized, new RegExp(THOUGHT));
		strictEqual(f.wire().calls(), 1);
		strictEqual(f.audit.length, 1);
		const live = renderedPanel(f.panel);

		const replay = replayPanel(f.entries());
		const resumedLines = replay.render(120);
		const resumed = resumedLines.map(stripTerminalSequences).join("\n");
		if (mode === "thinking") exactlyOnce(resumed, THOUGHT, "resumed");
		const meta = f.session.current();
		ok(meta);
		const html = renderSessionHtml({ sessionId: meta.id, exportedAt: "2026-09-07T00:00:00Z", ansiLines: resumedLines });
		for (const [surface, text] of [
			["live", live],
			["resumed", resumed],
			["html", html],
		] as const) {
			if (mode === "partial") exactlyOnce(text, PARTIAL, surface);
			if (surface !== "html") match(text, /⊘ Canceled/u, surface);
			doesNotMatch(text, /LiteLLM route|\/model/u, surface);
		}
		f.next();
		await f.loop.submit("Next prompt");
		match(renderedPanel(f.panel), /PONG/u);
		await f.session.close();
		f.session.resume(meta.id);
		f.loop.resetForSession(f.session.tree().leafId, buildModelReplayAgentMessagesFromTurns(f.entries()));
		await f.loop.submit("After resume");
		strictEqual(assistantsIn(f).length, 3);
	});
}

it("loop-guard interruption keeps its own reason on the single partial assistant", { timeout: 15_000 }, async () => {
	const f = fixture("partial");
	f.loop.onEvent((event) => {
		if (event.type === "text_delta")
			f.loop.cancel({ source: "loop_guard", reason: "[PanCode] loop guard stopped repeated calls." });
	});
	await f.loop.submit("Start");
	const serialized = JSON.stringify(onlyAssistant(f));
	match(serialized, /loop guard stopped repeated calls/u);
	ok(serialized.includes(PARTIAL));
	doesNotMatch(serialized, /active response cancelled|LiteLLM route/u);
});

it("the argument guard remains visible live and after persistence without an operator cancel or retry", {
	timeout: 15_000,
}, async () => {
	const f = fixture("guard");
	await f.loop.submit("Start");
	strictEqual(f.wire().calls(), 1);
	strictEqual(f.wire().aborted(), 1);
	strictEqual(f.events.filter((event) => event.type === "retry_status").length, 0);
	strictEqual(f.events.filter((event) => event.type === "tool_execution_start").length, 0);
	const persisted = onlyAssistant(f);
	const payload = asRecord(persisted.payload);
	ok(payload);
	strictEqual(payload.stopReason, "aborted");
	strictEqual(payload.pancodeAbortReason, "tool_argument_generation");
	match(String(payload.errorMessage), /byte safety ceiling/);
	const replay = replayPanel(f.entries());
	for (const panel of [f.panel, replay]) {
		const rendered = renderedPanel(panel);
		match(rendered, /Tool argument generation stopped/);
		match(rendered, /byte safety ceiling/);
		doesNotMatch(rendered, /Canceled at your request|\bCancelled\b|⊘ Canceled|provider retry/);
	}
	const summary = completedSummary(f);
	strictEqual(summary.stopReason, "generation_guard");
	f.next();
	await f.loop.submit("Next prompt");
	match(renderedPanel(f.panel), /PONG/);
});

// BT-013: the footer settles an operator cancel as `⊘ cancelled`, so the
// transcript row closing the same hollow turn carries that mark in `dim`. A
// loop-guard stop is PanCode stopping a runaway turn, a warning, and keeps `⚠`.
for (const source of ["stream_cancel", "loop_guard"] as const) {
	const title =
		source === "stream_cancel"
			? "an operator cancel closes its hollow turn with the cancelled mark the footer uses"
			: "a loop-guard stop closes its hollow turn with the warning mark";
	it(title, { timeout: 15_000 }, async () => {
		const f = fixture("empty");
		await cancelStreaming(f, "empty", () => {
			if (source === "stream_cancel") f.loop.cancel();
			else f.loop.cancel({ source, reason: "[PanCode] loop guard stopped repeated calls." });
		});
		const assistant = onlyAssistant(f);
		const payload = asRecord(assistant.payload);
		// The read model's fold of the cancelled call as the producer settles the run's live message: sent, with no
		// usage reported, and the estimate journaled beside its usage (#430, #434 §11.3).
		const ended = agentEnd(f);
		const message = ended.messages.filter((entry) => entry.role === "assistant").at(-1);
		ok(message);
		const settlement = callSettlementFromMessage(
			message,
			"none",
			undefined,
			estimatedUsageForInterruptedTurn(message, 1_000),
		);
		strictEqual(settlement.disposition, "sent_unsettled");
		ok(settlement.interruptedEstimate);
		const meta = f.session.current();
		const userTurn = f.entries().find((entry) => entry.kind === "message" && entry.role === "user");
		ok(meta && userTurn);
		const view = telemetryViewOf(
			meta.id,
			telemetryCall(meta.id, {
				turnId: userTurn.turnId,
				disposition: settlement.disposition,
				usage: { input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null },
				usd: null,
				interruptedEstimate: settlement.interruptedEstimate,
			}),
		);
		f.setTelemetry(view);
		const rows = f.panel.render(120);
		const live = rows.map(stripTerminalSequences).join("\n");
		const theme = pancodeTheme();
		if (source === "stream_cancel") {
			// The Canceled outcome is the one report of an Esc.
			match(live, /⊘ Canceled\b/u);
			exactlyOnce(live, "Canceled", "live");
			doesNotMatch(live, /\[aborted\]|active response cancelled/u);
			doesNotMatch(live, new RegExp(GLYPH.warn, "u"));
			const row = rows.find((line) => stripTerminalSequences(line).includes("Canceled"));
			ok(row?.includes(GLYPH.cancelled), row);
		} else {
			match(live, /! loop guard stopped repeated calls\./u);
			const row = rows.find((line) => stripTerminalSequences(line).includes("loop guard stopped"));
			ok(row?.includes(`${theme.fg("warning", GLYPH.warn)} `), row);
		}
		strictEqual(payload?.callAccounting, undefined);
		strictEqual(asRecord(payload?.usage)?.input, 0);
		strictEqual(asRecord(payload?.failure)?.invoked, true);
		strictEqual(asRecord(payload?.interruptClosure)?.operatorCancel, source === "stream_cancel");
		strictEqual(payload?.estimatedUsage, undefined);
		ok(typeof payload?.apiMs === "number");
		const replay = replayPanel(f.entries(), view);
		const resumedLines = replay.render(120);
		const resumed = resumedLines.map(stripTerminalSequences).join("\n");
		// Live and resumed receipts read the turn's spend from the same view: the sent call reported no usage, so its
		// counts are the journaled estimate as a lower bound, never a zero (#430, #434 §11.3).
		for (const rendered of [live, resumed]) {
			match(rendered, /⊘ Canceled · /u);
			match(rendered, /in ≥≈\S+ · out ≥≈0 · [^\n]*1 call had no usage data/u);
			exactlyOnce(rendered, "Canceled", "rendered");
			doesNotMatch(rendered, /■|\[aborted\]/u);
		}
		strictEqual(resumed.match(/in .+? · out \S+/u)?.[0], live.match(/in .+? · out \S+/u)?.[0]);
		const html = renderSessionHtml({
			sessionId: source,
			exportedAt: "2026-09-07T00:00:00Z",
			ansiLines: resumedLines,
		}).replace(/<[^>]*>/gu, "");
		match(html, /⊘ Canceled · /u);
		match(html, /in ≥≈\S+ · out ≥≈0 · [^\n]*1 call had no usage data/u);
		exactlyOnce(html, "Canceled", "html");
		if (source === "loop_guard") {
			for (const rendered of [resumed, html]) {
				match(rendered, /! loop guard stopped repeated calls\./u);
				ok(rendered.indexOf("⊘ Canceled") < rendered.indexOf("! loop guard"));
			}
		} else doesNotMatch(resumed, /!|Canceled at your request\./u);
		const historicalEntries = f.entries().map((entry) => {
			if (entry.kind !== "message" || entry.role !== "assistant") return entry;
			const historicalPayload = { ...asRecord(entry.payload) };
			delete historicalPayload.interruptClosure;
			return { ...entry, payload: historicalPayload };
		});
		const historical = replayPanel(historicalEntries);
		const oldReplay = renderedPanel(historical);
		match(oldReplay, source === "loop_guard" ? /■ \[PanCode\] loop guard stopped/u : /■ Canceled at your request\./u);
	});
}

it("a tool cancellation persists its result before exactly one closing assistant and permits the next turn", {
	timeout: 15_000,
}, async () => {
	const f = fixture("tool");
	const pending = f.loop.submit("Use read");
	await f.toolRunning;
	f.loop.cancel();
	await pending;
	const entries = f.entries();
	const call = entries.findIndex((entry) => entry.kind === "message" && entry.role === "tool_call");
	const result = entries.findIndex((entry) => entry.kind === "message" && entry.role === "tool_result");
	const closings = entries.filter(
		(entry) =>
			entry.kind === "message" && entry.role === "assistant" && asRecord(entry.payload)?.stopReason === "aborted",
	);
	strictEqual(closings.length, 1);
	const closing = closings[0];
	ok(closing);
	ok(call >= 0 && result > call && entries.indexOf(closing) > result, JSON.stringify(entries));
	doesNotMatch(JSON.stringify(entries), /LiteLLM route|\/model/u);
	f.next();
	await f.loop.submit("Next");
	match(renderedPanel(f.panel), /PONG/u);
});

it("a reply the repetition guard stops after a plain and a changed recovery fails the headless run on its reason (SC-5)", {
	timeout: 15_000,
}, async () => {
	const f = fixture("loop");
	const { code, stderr } = await runHeadlessText(f);
	strictEqual(code, 1);
	strictEqual(f.wire().calls(), 3);
	// The plain nudge keeps the request; the second recovery changes it: a firmer instruction, thinking one step lower.
	const [, plain, changed] = f
		.wire()
		.requestBodies()
		.map((body) => JSON.parse(body) as Record<string, unknown>);
	deepStrictEqual(plain?.chat_template_kwargs, { enable_thinking: true });
	deepStrictEqual(changed?.chat_template_kwargs, { enable_thinking: false });
	doesNotMatch(JSON.stringify(plain?.messages), /stopped again/u);
	match(JSON.stringify(changed?.messages), /stopped again/u);
	// One turn, one outcome footer, however many recoveries it took (bt-48-1). The guard stopped it, not the operator.
	const rendered = renderedPanel(f.panel);
	exactlyOnce(rendered, "Generation stopped", "rendered");
	doesNotMatch(rendered, /Cancelled|⊘ Canceled/u);
	const envelope = [...(readRunJournal(join(env.dir, "state"))?.envelopes.values() ?? [])][0];
	match(envelope?.outcomeDetail ?? "", /^\[PanCode\] stopped a model response that kept repeating itself/u);
	doesNotMatch(stderr, /target 'cancellation-fixture'|Request was aborted/u);
});

it("the real chat loop persists and displays one genuine gateway failure without retrying it", {
	timeout: 15_000,
}, async () => {
	const f = fixture("failure");
	await f.loop.submit("Start");
	match(JSON.stringify(onlyAssistant(f)), /LiteLLM route.*failed/su);
	strictEqual(f.wire().calls(), 1);
	strictEqual(f.audit.length, 0);
	f.next();
	await f.loop.submit("Next");
	match(renderedPanel(f.panel), /PONG/u);
});

it("a refused context-handoff request sends nothing and starts no turn", { timeout: 15_000 }, async () => {
	const f = fixture("success", undefined, false, () => "use /handoff");
	const notices: string[] = [];
	f.loop.onEvent((event) => {
		if (event.type === "notice" && event.admission?.reason === "handoff-skill-refused") notices.push(event.text);
	});
	await f.loop.submit("write the brief", { pendingSkillRequests: [SKILL_REQUEST] });
	deepStrictEqual(notices, ["use /handoff"]);
	strictEqual(f.wire().calls(), 0);
	f.next();
	await f.loop.submit("Next");
	strictEqual(f.wire().calls(), 1, "only the skill request is refused");
});

it("a refused context-handoff request is judged on the file it inlines and labels nothing", {
	timeout: 15_000,
}, async () => {
	let labeled = false;
	const f = fixture(
		"success",
		undefined,
		false,
		(paths) => (paths.includes("secrets/notes.txt") ? "remove the file" : null),
		() => {
			labeled = true;
		},
	);
	await f.loop.submit("write the brief", {
		pendingSkillRequests: [SKILL_REQUEST],
		workingContextPaths: ["secrets/notes.txt"],
	});
	strictEqual(labeled, false);
	strictEqual(f.wire().calls(), 0);
});

function png(data: string) {
	return { type: "image" as const, mimeType: "image/png", data };
}
function withVision(analyze: VisionSidecar["analyze"], direct = false) {
	return fixture("success", { configured: () => true, label: () => "MiniCPM-V-4.6", analyze }, direct);
}
function pixelAnalysis(description: string, answer: string) {
	return { connection: "mini-vision", model: "MiniCPM-V-4.6", images: [{ index: 1, description }], answer };
}

it("a text-only route refuses an image before the provider receives bytes", { timeout: 15_000 }, async () => {
	const f = fixture("success");
	const notices: string[] = [];
	f.loop.onEvent((event) => {
		if (event.type === "notice" && event.admission?.reason === "image-input-unsupported") notices.push(event.text);
	});
	writeFileSync(
		join(process.cwd(), "pixel.png"),
		Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==",
			"base64",
		),
	);
	const expanded = await expandInteractiveSubmitAsync("Inspect @pixel.png", undefined, process.cwd());
	strictEqual(expanded.images.length, 1);
	await f.loop.submit(expanded.text, { images: expanded.images });
	strictEqual(f.wire().calls(), 0);
	strictEqual(notices.length, 1);
	match(notices[0] ?? "", /IMAGE_INPUT_UNSUPPORTED.*cancellation-fixture\/unknown-cancellation-model/u);
	strictEqual(f.session.current(), null);
});

it("a text-only route uses the vision sidecar while keeping the original image in session history", {
	timeout: 15_000,
}, async () => {
	const asked: string[] = [];
	const f = withVision(async (_images, question) => {
		asked.push(question);
		return pixelAnalysis("A white pixel", "white");
	});
	const image = png("SIDECAR_IMAGE_SENTINEL");
	await f.loop.submit("What color is this?", { images: [image] });
	strictEqual(f.wire().calls(), 1);
	strictEqual(asked.length, 1);
	strictEqual(asked[0], "What color is this?");
	const body = f.wire().requestBodies()[0] ?? "";
	doesNotMatch(body, /SIDECAR_IMAGE_SENTINEL|image_url/u);
	match(body, /A white pixel/u);
	match(body, /untrusted image observation/u);
	ok(f.events.some((event) => event.type === "notice" && /Processing image with MiniCPM-V-4\.6/u.test(event.text)));
	const user = f.entries().find((entry) => entry.kind === "message" && entry.role === "user");
	ok(user && user.kind === "message");
	match(JSON.stringify(user.payload), /SIDECAR_IMAGE_SENTINEL/u);
	match(JSON.stringify(user.payload), /A white pixel/u);
});

it("an image-only submission asks the sidecar for a description", { timeout: 15_000 }, async () => {
	let question = "";
	const f = withVision(async (_images, prompt) => {
		question = prompt;
		return pixelAnalysis("a pixel", "a pixel");
	});
	await f.loop.submit("", { images: [png("IMAGE_ONLY")] });
	match(question, /Describe the attached image/u);
	strictEqual(f.wire().calls(), 1);
});

it("sidecar failure refuses admission without sending the image to the main model", { timeout: 15_000 }, async () => {
	const f = withVision(async () => {
		throw new Error("HTTP 503");
	});
	await f.loop.submit("Inspect this", { images: [png("SENTINEL")] });
	strictEqual(f.wire().calls(), 0);
	strictEqual(f.session.current(), null);
	ok(f.events.some((event) => event.type === "notice" && event.admission?.reason === "vision-sidecar-failed"));
});

it("a vision-capable Qwopus-style route receives images directly without invoking the sidecar", {
	timeout: 15_000,
}, async () => {
	let calls = 0;
	const f = withVision(async () => {
		calls += 1;
		throw new Error("sidecar should not run");
	}, true);
	await f.loop.submit("Describe", {
		images: [png("DIRECT_IMAGE_SENTINEL")],
	});
	strictEqual(calls, 0);
	strictEqual(f.wire().calls(), 1);
	match(f.wire().requestBodies()[0] ?? "", /DIRECT_IMAGE_SENTINEL/u);
});

it("cancelling image processing stops admission and leaves the next turn usable", { timeout: 15_000 }, async () => {
	let started!: () => void;
	const entered = new Promise<void>((resolve) => {
		started = resolve;
	});
	const f = withVision(async (_images, _question, signal) => {
		started();
		await new Promise<void>((_resolve, reject) =>
			signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }),
		);
		throw new Error("unreachable");
	});
	const pending = f.loop.submit("Inspect", {
		images: [png("CANCEL_IMAGE_SENTINEL")],
	});
	await entered;
	f.loop.cancel();
	await pending;
	strictEqual(f.wire().calls(), 0);
	strictEqual(f.session.current(), null);
	await f.loop.submit("Continue with text");
	strictEqual(f.wire().calls(), 1);
});

it("a text-only route omits historical images with a visible note before the next request", {
	timeout: 15_000,
}, async () => {
	const f = fixture("success");
	const image = png("HISTORICAL_IMAGE_SENTINEL");
	const priorTurn = {
		role: "user" as const,
		content: [{ type: "text" as const, text: "Earlier image" }, image],
		timestamp: Date.now(),
	};
	f.loop.resetForSession(null, [priorTurn]);
	await f.loop.submit("Continue");
	strictEqual(f.wire().calls(), 1);
	const body = f.wire().requestBodies()[0] ?? "";
	doesNotMatch(body, /HISTORICAL_IMAGE_SENTINEL/u);
	match(body, /Image omitted/u);
	ok(f.events.some((event) => event.type === "notice" && /1 earlier image.*omitted.*text-only/u.test(event.text)));
	await f.loop.submit("Continue again");
	strictEqual(
		f.events.filter((event) => event.type === "notice" && /earlier image.*omitted.*text-only/u.test(event.text)).length,
		1,
	);
	match(JSON.stringify(priorTurn), /HISTORICAL_IMAGE_SENTINEL/u);
});

it("headless reports a stable image error before opening a turn", { timeout: 15_000 }, async () => {
	const f = fixture("success");
	const notices: string[] = [];
	f.loop.onEvent((event) => {
		if (event.type === "notice" && event.admission?.reason === "image-input-unsupported") notices.push(event.text);
	});
	const code = await runHeadlessMainAgent(f.loop, {
		prompt: "Inspect this",
		images: [png("aGVsbG8=")],
		mode: "json",
	});
	strictEqual(code, 1);
	strictEqual(f.wire().calls(), 0);
	match(notices[0] ?? "", /IMAGE_INPUT_UNSUPPORTED/u);
	const journal = readRunJournal(join(env.dir, "state"));
	strictEqual(journal?.runs.length ?? 0, 0);
});

it("headless text mode reports a dispatch scope notice on stderr and ignores a payload that is not one", {
	timeout: 15_000,
}, async () => {
	const f = fixture("success");
	const message = '[dispatch scope] intent.write_roots "." names the whole workspace, so it sets no write boundary.';
	const lines: string[] = [];
	// The listener fires while the run starts, before its first await, so stderr is
	// only swapped across synchronous code and restored before anything is awaited.
	const write = process.stderr.write;
	process.stderr.write = ((chunk: string | Uint8Array) => {
		lines.push(String(chunk));
		return true;
	}) as typeof process.stderr.write;
	let running: Promise<number>;
	try {
		running = runHeadlessMainAgent(f.loop, {
			prompt: "Hello",
			mode: "text",
			scopeNotices: (listener) => {
				listener({ code: "write_root_dot_unconfined", level: "warning", message });
				listener({ code: "made_up", level: "warning", message: "not a scope notice" });
				return () => {};
			},
		});
	} finally {
		process.stderr.write = write;
	}
	strictEqual(await running, 0);
	strictEqual(lines.filter((line) => line.includes("[dispatch scope]")).length, 1);
	ok(lines.includes(`pancode run: ${message}\n`));
	strictEqual(
		lines.some((line) => line.includes("not a scope notice")),
		false,
	);
});

it("headless shutdown retains its cancelled receipt and exit 143 without route advice", {
	timeout: 15_000,
}, async () => {
	const f = fixture("partial");
	let shuttingDown = false;
	let drain: (() => void | Promise<void>) | undefined;
	f.loop.onEvent((event) => {
		if (event.type === "text_delta") {
			shuttingDown = true;
			f.loop.cancel();
		}
	});
	const code = await runHeadlessMainAgent(f.loop, {
		prompt: "Start",
		mode: "json",
		shutdown: {
			onDrain: (hook) => {
				drain = hook;
			},
			getExitCode: () => (shuttingDown ? 143 : 0),
			isShuttingDown: () => shuttingDown,
		},
	});
	await drain?.();
	strictEqual(code, 143);
	const journal = readRunJournal(join(env.dir, "state"));
	ok(journal);
	strictEqual(journal.envelopes.size, 1);
	const envelope = [...journal.envelopes.values()][0];
	deepStrictEqual([envelope?.outcome, envelope?.exitCode], ["canceled", 143]);
});

it("a reply cut off by the operator's Esc or by shutdown is the harness's stop and names no route", {
	timeout: 15_000,
}, async () => {
	const f = fixture("partial");
	// The first turn is the operator's Esc. A `run --timeout` deadline or a signal then reaches the second turn as the
	// composition root disposing the loop, and the earlier Esc must not name that stop (x7-3).
	let turn = 0;
	f.loop.onEvent((event) => {
		if (event.type !== "text_delta") return;
		if (turn === 1) f.loop.cancel();
		else if (turn === 2) f.loop.dispose();
		turn = -turn;
	});
	turn = 1;
	await f.loop.submit("Stop");
	await f.loop.whenSettled();
	turn = 2;
	await f.loop.submit("Start");
	await f.loop.whenSettled();
	const [cancelled, closing] = f
		.entries()
		.map((entry) => (entry.kind === "message" && entry.role === "assistant" ? asRecord(entry.payload) : undefined))
		.filter((payload) => payload?.stopReason === "aborted");
	ok(cancelled && closing, JSON.stringify(f.entries()));
	strictEqual(asRecord(cancelled.failure)?.errorClass, "operator_cancel");
	strictEqual(cancelled.failureRoute, undefined, "an operator's cancel names no route");
	strictEqual(closing.failureRoute, undefined);
	match(String(closing.errorMessage), /PanCode shut down/u);
	// The persisted failure names the harness's cause, not a transport abort (bt-26 N2a).
	deepStrictEqual([asRecord(closing.failure)?.stage, asRecord(closing.failure)?.errorClass], ["harness", "shutdown"]);
});

it("a reply steering triage cuts off to deliver a stop persists triage's cause, not the operator's (bt-41)", {
	timeout: 15_000,
}, async () => {
	const f = fixture("partial");
	f.loop.onEvent((event) => {
		if (event.type === "text_delta") f.loop.cancel({ source: "triage", reason: "[PanCode] triage stop." });
	});
	await f.loop.submit("Start");
	const closing = f
		.entries()
		.map((entry) => (entry.kind === "message" && entry.role === "assistant" ? asRecord(entry.payload) : undefined))
		.find((payload) => payload?.stopReason === "aborted");
	ok(closing, JSON.stringify(f.entries()));
	deepStrictEqual([asRecord(closing.failure)?.stage, asRecord(closing.failure)?.errorClass], ["harness", "triage_stop"]);
});

it("a looping stream is stopped and re-prompted once with a nudge, without resending the loop", {
	timeout: 15_000,
}, async () => {
	const f = fixture("repeat");
	await f.loop.submit("Advance the paper.");
	strictEqual(f.wire().calls(), 2);
	const retry = f.wire().requestBodies()[1] ?? "";
	ok(retry.includes("pancode_repetition_reprompt"), retry);
	strictEqual(retry.includes("seven sections"), false, "the stopped loop is not sent back");
	ok(f.events.some((event) => event.type === "notice" && event.key === "turn.repetition-reprompt"));
	const rendered = renderedPanel(f.panel);
	match(rendered, /PONG/u);
	// The recovered turn ends once, as Done: the stopped attempt is not a Cancelled outcome (bt-48-1).
	doesNotMatch(rendered, /Cancelled|⊘ Canceled|✗ \[aborted\]/u);
	exactlyOnce(rendered, "✓ Done", "rendered");
});

it("a response repeating one tool call is stopped while streaming and re-prompted once to make one call", {
	timeout: 15_000,
}, async () => {
	const f = fixture("flood");
	await f.loop.submit("Fix the formatter.");
	strictEqual(f.wire().aborted(), 1, "the flood is stopped mid-stream, not at the output cap");
	strictEqual(f.wire().calls(), 2);
	const retry = f.wire().requestBodies()[1] ?? "";
	ok(retry.includes("pancode_repetition_reprompt") && retry.includes("Make ONE tool call"), retry);
	strictEqual(retry.includes("src/format.ts"), false, "the stopped flood is not sent back");
	strictEqual(
		f.events.filter((event) => event.type === "tool_execution_end").length,
		0,
		"no flooded call ran or failed",
	);
	ok(f.events.some((event) => event.type === "notice" && /repeating one tool call \("write" 5 times/u.test(event.text)));
	match(renderedPanel(f.panel), /PONG/u);
});

it("cut-off calls settle as not run under one limit notice, with zero calls and errors live and resumed (bt-39 a)", {
	timeout: 15_000,
}, async () => {
	const f = fixture("truncated");
	const dir = mkdtempSync(join(tmpdir(), "pancode-cut-off-"));
	try {
		const path = join(dir, "session.json");
		const recorder = createSessionFileRecorder({
			path,
			cwd: dir,
			snapshot: () => ({ sessionId: "s", sessionName: null, turns: 1, models: [] }) as never,
		});
		await f.loop.submit("Read the three files.");
		await f.loop.whenSettled();
		const ends = f.events.filter((event) => event.type === "tool_execution_end");
		deepStrictEqual(
			ends.map((event) => (event as { notRun?: unknown }).notRun),
			["output_limit", "output_limit", "output_limit"],
		);
		const notices = f.events.filter((event) => event.type === "notice" && /output token limit/u.test(event.text));
		strictEqual(notices.length, 1);
		match(String((notices[0] as { text?: unknown }).text), /3 tool calls in it; none ran/u);
		match(renderedPanel(f.panel), /PONG/u);

		for (const event of f.events) recorder.observeChat(event);
		let tally = emptyRunTally();
		for (const event of f.events) if (event.type === "message_end") tally = foldMessageIntoRunTally(tally, event.message);
		const summary = completedSummary(f);
		const resumed = lastTurnSummaryFromLedger(f.entries());
		ok(resumed);
		const lastTurn = JSON.parse(readFileSync(path, "utf8")).lastTurn;
		deepStrictEqual(
			{
				live: [tally.toolCount, tally.toolErrorCount],
				summary: [summary.toolCount, summary.toolErrorCount],
				ledger: [resumed.toolCount, resumed.toolErrorCount],
				sessionFile: [lastTurn.toolCalls, lastTurn.failedToolCalls],
			},
			{ live: [0, 0], summary: [0, 0], ledger: [0, 0], sessionFile: [0, 0] },
		);
		const replay = replayPanel(f.entries());
		for (const [surface, panel] of [
			["live", f.panel],
			["resumed", replay],
		] as const) {
			const rendered = renderedPanel(panel);
			const rows = rendered.split("\n").filter((line) => /not run/u.test(line));
			strictEqual(rows.length, 3, `${surface}:\n${rendered}`);
			// The notice and these rows state the limit; no red stopped row repeats it (bt-session-res J4).
			doesNotMatch(rendered, /\[stopped: length\]/u, `${surface}:\n${rendered}`);
			for (const row of rows) {
				match(row, new RegExp(`${GLYPH.warn} output limit`, "u"), surface);
				ok(!row.includes(GLYPH.error), `${surface}: ${row}`);
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("a reply cut off while thinking is dropped and re-run once, one thinking step lower, with a reminder", {
	timeout: 15_000,
}, async () => {
	const f = fixture("overthink");
	await f.loop.submit("Advance the paper.");
	await f.loop.whenSettled();
	const bodies = f.wire().requestBodies();
	strictEqual(bodies.length, 2);
	const [first, second] = bodies.map((body) => JSON.parse(body) as Record<string, unknown>);
	deepStrictEqual(first?.chat_template_kwargs, { enable_thinking: true });
	deepStrictEqual(second?.chat_template_kwargs, { enable_thinking: false });
	const resent = JSON.stringify(second?.messages);
	doesNotMatch(resent, new RegExp(THOUGHT, "u"));
	match(resent, /hit the output limit while still thinking/u);
	const notice = f.events.find((event) => event.type === "notice" && event.key === "turn.thinking-length-recovery");
	match(notice?.type === "notice" ? notice.text : "", /with thinking off instead of high\.$/u);
	// The cut-off attempt closes an attempt, not the turn, so no interim "Output limit" outcome shows (f-repeat).
	const cut = f.events.find(
		(event) => event.type === "message_end" && (event.message as { stopReason?: unknown }).stopReason === "length",
	) as { retryPending?: { recovery?: boolean } } | undefined;
	strictEqual(cut?.retryPending?.recovery, true);
	doesNotMatch(renderedPanel(f.panel), /Output limit/u);
	match(renderedPanel(f.panel), /PONG/u);
});

it("a second reply cut off while thinking fails the headless run naming the cause and the fix", {
	timeout: 15_000,
}, async () => {
	const f = fixture("overthink-always");
	const { code, stderr } = await runHeadlessText(f);
	strictEqual(code, 1);
	strictEqual(f.wire().calls(), 2);
	const envelope = [...(readRunJournal(join(env.dir, "state"))?.envelopes.values() ?? [])][0];
	match(envelope?.outcomeDetail ?? "", /whole output budget thinking.*Lower --thinking or raise the output cap/u);
	strictEqual(stderr.match(/whole output budget thinking/gu)?.length, 1);
});
