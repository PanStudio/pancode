// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionHookEvent } from "@pancode/sdk/extension";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { createTelemetryHub, telemetryHub } from "../../src/core/telemetry/hub.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { createExtensionRuntimeHookBridge } from "../../src/domains/extensions/runtime-hook-bridge.js";
import { installExtension, listInstalledExtensions } from "../../src/domains/extensions/state.js";
import { createMiddlewareBundle } from "../../src/domains/middleware/extension.js";
import { createMiddlewareToolChoiceControl } from "../../src/domains/middleware/tool-choice-control.js";
import { readServedPlugins } from "../../src/domains/plugins/index.js";
import type { PromptsContract } from "../../src/domains/prompts/contract.js";
import type { ProvidersContract, RuntimeDescriptor } from "../../src/domains/providers/index.js";
import type { SessionContract, TurnInput } from "../../src/domains/session/contract.js";
import type { SessionEntry } from "../../src/domains/session/entries.js";
import type { TelemetryContract } from "../../src/domains/telemetry/contract.js";
import { createSessionJournals } from "../../src/domains/telemetry/session-journals.js";
import { createEngineAgent } from "../../src/engine/agent.js";
import { registerEngineFauxProvider } from "../../src/engine/api-registry.js";
import {
	createLoopGuardRegistration,
	INTERACTIVE_LOOP_BLOCK_BUDGET,
	INTERACTIVE_SAME_CALL_BLOCK_LIMIT,
} from "../../src/engine/loop-guard.js";
import type { AgentEvent, AgentMessage } from "../../src/engine/types.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { buildExtensionPromptGate } from "../../src/entry/extension-runtime-hooks.js";
import { classifyTurnEnding } from "../../src/session-control/chat-loop/messages.js";
import type { CreateChatLoopDeps, PromptSubmitInput } from "../../src/session-control/chat-loop.js";
import { createChatLoop } from "../../src/session-control/chat-loop.js";
import { subscribeLoopGuardStop } from "../../src/session-control/loop-guard-interrupt.js";
import { ContinuationState } from "../../src/session-control/turn-state.js";
import { FINISH_REPLY_REQUEST, finishTool, type SealedCompletion } from "../../src/tools/finish.js";
import { createRegistry } from "../../src/tools/registry.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { loopSafety } from "../harness/loop-guard.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

const SECRET = "sk-ant-api03-continuationfixture0123456789abcdefghijklmnop";

/**
 * A yolo turn the tool budget stopped after a failed bash call, through the real chat loop and turn runtime. With
 * `declared`, the same turn also calls `finish` alone while a required tool is still pending, and the fixture records
 * the turn runtime's finishTurn decision. With `handover`, an operator message is queued when that declared turn
 * finishes and carries the run into a second, undeclared turn that ends with a required tool still pending. With `bare`,
 * the yolo continuation that follows offers the turn runtime's beforeToolCall finish calls with no reply text, before
 * and after an operator message is handed into it, and the last one runs and declares. With `rounds`, two yolo
 * continuations of that prompt each run a tool and end undeclared; the first crosses the budget again.
 */
async function stoppedTurn(
	dir: string,
	mode: "undeclared" | "declared" | "handover" | "bare" | "rounds" | "narrated" | "continued",
) {
	const declared = mode === "declared" || mode === "handover";
	const headless = mode === "rounds" || mode === "narrated" || mode === "continued";
	const journals = createSessionJournals(pancodeStateDir(), () => {
		throw new Error("fixture journal unavailable");
	});
	let queued = false;
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.chat.prewarm = false;
	const context = dispatchStubContext({ settings });
	const connection = settings.connections[0];
	ok(connection);
	settings.chat.connection = connection.id;
	settings.chat.model = connection.defaultModel ?? "gpt-4o";
	const entries: SessionEntry[] = [];
	let leaf: string | null = null;
	const session = {
		current: () => ({ id: "continuation-session", cwd: dir, cwdHash: "continuation-repo" }),
		tree: () => ({ leafId: leaf }),
		pendingCreate: () => null,
		leafId: () => leaf,
		append(turn: TurnInput) {
			const id = turn.id ?? `turn-${entries.length + 1}`;
			leaf = id;
			entries.push({
				kind: "message",
				turnId: id,
				parentTurnId: turn.parentId,
				timestamp: new Date().toISOString(),
				role: turn.kind,
				payload: turn.payload,
			} as SessionEntry);
			return { id };
		},
		appendEntry(entry: Parameters<SessionContract["appendEntry"]>[0]) {
			const row = { ...entry, turnId: `entry-${entries.length + 1}`, timestamp: new Date().toISOString() } as SessionEntry;
			entries.push(row);
			return row;
		},
	} as unknown as SessionContract;
	const submitted: PromptSubmitInput[] = [];
	const decisions: unknown[] = [];
	const gates: string[] = [];
	const toolChoice = createMiddlewareToolChoiceControl();
	const toolRegistry = createRegistry({ safety: createWorkerSafety() });
	toolRegistry.register(finishTool);
	let prompts = 0;
	const loop = createChatLoop({
		middlewareToolChoice: toolChoice,
		toolRegistry,
		// FX-41's shared finish round needs a chain nobody watches; an operator's chain in a session is attended (CLI-P46).
		...(headless ? { headless: true } : {}),
		telemetry: { acquireTelemetrySession: journals.acquire } as unknown as TelemetryContract,
		getSettings: () => settings,
		getAutonomy: () => "yolo",
		providers: context.getContract("providers") as ProvidersContract,
		knownConnections: () => new Set([connection.id]),
		session,
		bus: context.bus,
		readSessionEntries: () => entries,
		promptSubmit: async (input) => {
			submitted.push(input);
			return { kind: "pass", text: input.text };
		},
		createAgent: ((agentOptions: Parameters<NonNullable<CreateChatLoopDeps["createAgent"]>>[0]) => {
			let listener: (event: AgentEvent) => unknown = () => {};
			const state = { ...agentOptions?.initialState, messages: [] as AgentMessage[] };
			// Execute a bare finish call through the real beforeToolCall + finish.run seam and emit its tool events.
			const gate = async (call: { type: "toolCall"; id: string; name: string; arguments: unknown }) => {
				const assistantMessage = {
					role: "assistant",
					content: [{ type: "thinking", thinking: "done" }, call],
					stopReason: "toolUse",
					timestamp: Date.now(),
				} as unknown as AgentMessage;
				state.messages.push(assistantMessage);
				const beforeToolCall = (
					agentOptions as unknown as {
						beforeToolCall?: (context: {
							assistantMessage: unknown;
							toolCall: unknown;
						}) => Promise<{ reason?: string } | undefined>;
					}
				).beforeToolCall;
				const blocked = await beforeToolCall?.({ assistantMessage, toolCall: call });
				if (blocked?.reason) {
					gates.push(blocked.reason);
					return;
				}
				const tool = state.tools?.find((candidate) => candidate.name === call.name);
				if (!tool) {
					gates.push("ran");
					return;
				}
				await listener({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.arguments });
				const result = await tool.execute(call.id, call.arguments as Record<string, unknown>);
				const isError = (result as { isError?: boolean }).isError === true;
				await listener({
					type: "tool_execution_end",
					toolCallId: call.id,
					toolName: call.name,
					result,
					isError,
				} as unknown as AgentEvent);
				await push({
					...result,
					role: "toolResult",
					toolName: call.name,
					toolCallId: call.id,
					isError,
					timestamp: Date.now(),
				} as AgentMessage);
				const text = result.content.find((block) => block.type === "text")?.text ?? "";
				gates.push(text);
			};
			const push = async (message: AgentMessage) => {
				state.messages.push(message);
				await listener({ type: "message_end", message } as AgentEvent);
			};
			const agent = {
				state,
				subscribe: (next: typeof listener) => {
					listener = next;
					return () => {};
				},
				abort() {},
				clearAllQueues() {},
				hasQueuedMessages: () => queued,
				async continue() {
					throw new Error("the fixture never retries");
				},
				async prompt(input?: unknown) {
					prompts++;
					await listener({ type: "agent_start" });
					await listener({ type: "turn_start" });
					if (prompts === 2 && mode === "continued") {
						// Pi settles the submitted continuation prompt as a user message before the first round.
						const text = typeof input === "string" ? input : "";
						await push({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() } as AgentMessage);
						await gate({ type: "toolCall", id: "call-c", name: "finish", arguments: { state: "done" } });
					}
					if (prompts === 1) {
						// The stopped turn's last call: a failed bash run whose args carry a secret and a long string.
						await push({
							role: "assistant",
							content: [
								{
									type: "toolCall",
									id: "call-1",
									name: "bash",
									arguments: { command: `curl -H 'x-api-key: ${SECRET}' https://example.invalid`, note: "n".repeat(900) },
								},
							],
							stopReason: "toolUse",
							timestamp: Date.now(),
						} as unknown as AgentMessage);
						await push({
							role: "toolResult",
							toolCallId: "call-1",
							toolName: "bash",
							content: [{ type: "text", text: "exit 22" }],
							isError: true,
							timestamp: Date.now(),
						} as unknown as AgentMessage);
						context.bus.emit("safety.tool_budget_exceeded", {
							tool: "bash",
							callsThisTurn: 60,
							softBudget: 60,
							hardCeiling: 75,
							interrupted: false,
							at: Date.now(),
						});
						if (mode === "narrated") {
							// Narration beside a work call is never the headless answer, so it is no reply (CLI-P49).
							await push({
								role: "assistant",
								content: [
									{ type: "text", text: "Let me read package.json." },
									{ type: "toolCall", id: "call-r", name: "read", arguments: { path: "package.json" } },
								],
								stopReason: "toolUse",
								timestamp: Date.now(),
							} as unknown as AgentMessage);
							await gate({ type: "toolCall", id: "call-n", name: "finish", arguments: { state: "done" } });
						}
						if (mode === "continued")
							await push({
								role: "assistant",
								content: [{ type: "text", text: "The CI run is still red." }],
								stopReason: "stop",
								timestamp: Date.now(),
							} as unknown as AgentMessage);
					}
					if (prompts === 1 && declared) {
						// A middleware required verify; the provider fell back to auto and the model called finish alone.
						toolChoice.apply([{ kind: "require_tool", toolName: "verify" }]);
						const message = {
							role: "assistant",
							content: [{ type: "toolCall", id: "call-f", name: "finish", arguments: { state: "partly_done" } }],
							stopReason: "toolUse",
							toolRounds: [{ kind: "required", toolName: "verify", choice: "auto" }],
							timestamp: Date.now(),
						} as unknown as AgentMessage;
						await push(message);
						const completion = { state: "partly_done", limitations: [], unverified: [] };
						const result = { content: [{ type: "text", text: "declared" }], details: { completion }, terminate: true };
						await listener({ type: "tool_execution_start", toolCallId: "call-f", toolName: "finish", args: completion });
						await listener({
							type: "tool_execution_end",
							toolCallId: "call-f",
							toolName: "finish",
							result,
							isError: false,
						} as unknown as AgentEvent);
						queued = mode === "handover";
						decisions.push(await agent.finishTurn?.({ message, toolResults: [] }));
						if (mode === "handover") {
							// The engine carries the run on with the queued message: a new turn that declares nothing.
							queued = false;
							await listener({ type: "turn_start" });
							await push({
								role: "user",
								content: [{ type: "text", text: "also update the notes" }],
								timestamp: Date.now(),
							} as AgentMessage);
							toolChoice.apply([{ kind: "require_tool", toolName: "verify" }]);
							const next = {
								role: "assistant",
								content: [{ type: "text", text: "Updated." }],
								stopReason: "stop",
								toolRounds: [{ kind: "required", toolName: "verify", choice: "auto" }],
								timestamp: Date.now(),
							} as unknown as AgentMessage;
							await push(next);
							decisions.push(await agent.finishTurn?.({ message: next, toolResults: [] }));
							await listener({ type: "agent_end", messages: [next] });
							return;
						}
						await listener({ type: "agent_end", messages: [message] });
						return;
					}
					if (prompts === 2 && mode === "bare") {
						const text = typeof input === "string" ? input : "";
						await push({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() } as AgentMessage);
						const finish = { type: "toolCall" as const, id: "call-b", name: "finish", arguments: { state: "done" } };
						// Bare finish records its declaration and asks for the reply, an ordinary row (never protocolRetry).
						await gate({ ...finish, id: "call-r" });
						// An operator message handed into the run starts a new user turn; a bare finish there asks again.
						await push({
							role: "user",
							content: [{ type: "text", text: "what changed?" }],
							timestamp: Date.now(),
						} as AgentMessage);
						await gate({ ...finish, id: "call-g" });
						await gate(finish);
						// #316: the reply that follows ends the turn on the declaration already recorded.
						const reply = {
							role: "assistant",
							content: [{ type: "text", text: "Nothing changed: CI is green." }],
							stopReason: "stop",
							timestamp: Date.now(),
						} as AgentMessage;
						await push(reply);
						decisions.push(await agent.finishTurn?.({ message: reply, toolResults: [] }));
						await listener({ type: "agent_end", messages: state.messages });
						return;
					}
					if (mode === "rounds" && (prompts === 2 || prompts === 3)) {
						// An unattended continuation that did work and ended without declaring: the finish round's case.
						(state as { tools?: Array<{ name: string }> }).tools = [{ name: "finish" }];
						const args = { command: "true" };
						await listener({ type: "tool_execution_start", toolCallId: `call-${prompts}`, toolName: "bash", args });
						await listener({
							type: "tool_execution_end",
							toolCallId: `call-${prompts}`,
							toolName: "bash",
							result: { content: [{ type: "text", text: "ok" }] },
							isError: false,
						} as unknown as AgentEvent);
						const reply = {
							role: "assistant",
							content: [{ type: "text", text: "Still going." }],
							stopReason: "stop",
							timestamp: Date.now(),
						} as AgentMessage;
						await push(reply);
						decisions.push(await agent.finishTurn?.({ message: reply, toolResults: [] }));
						if (prompts === 2)
							context.bus.emit("safety.tool_budget_exceeded", {
								tool: "bash",
								callsThisTurn: 60,
								softBudget: 60,
								hardCeiling: 75,
								interrupted: false,
								at: Date.now(),
							});
						await listener({ type: "agent_end", messages: [reply] });
						return;
					}
					const message = {
						role: "assistant",
						content: [{ type: "text", text: "fixture reply" }],
						stopReason: "stop",
						timestamp: Date.now(),
					} as AgentMessage;
					await push(message);
					await listener({ type: "agent_end", messages: [message] });
				},
			} as {
				state: typeof state;
				finishTurn?: (turn: { message: AgentMessage; toolResults: AgentMessage[] }) => Promise<unknown>;
			} & Record<string, unknown>;
			return { requestCorrelationId: () => undefined, agent };
		}) as unknown as NonNullable<CreateChatLoopDeps["createAgent"]>,
	});
	let sealed: SealedCompletion | null = null;
	const turns: Array<{ bareFinishRefusals?: number }> = [];
	const unsubscribe = telemetryHub().subscribe("turn.settled", (payload: unknown) => {
		turns.push(payload as { bareFinishRefusals?: number });
	});
	try {
		await loop.submit("poll CI until green");
		await loop.whenSettled();
		sealed = loop.lastTurnCompletion?.() ?? null;
	} finally {
		loop.dispose();
		await loop.whenSettled();
		unsubscribe();
		await journals.flush();
	}
	return { submitted, decisions, entries, gates, sealed, turns };
}

test("a continuation's prompt_submit names the last tool call; an operator prompt does not", async (t) => {
	const scratch = await isolatePancodeEnv("pancode-continuation-call-");
	t.after(() => scratch.restore());
	const { submitted } = await stoppedTurn(scratch.dir, "undeclared");

	strictEqual(submitted.length, 2);
	const [operator, continuation] = submitted;
	strictEqual(operator?.origin.origin, "operator");
	strictEqual(operator?.origin.lastToolCall, undefined);
	strictEqual(continuation?.origin.origin, "continuation");
	const call = continuation?.origin.lastToolCall;
	ok(call);
	strictEqual(call.tool, "bash");
	strictEqual(call.outcome, "error");
	const command = String(call.args?.command);
	ok(!command.includes(SECRET), command);
	ok(command.startsWith("curl -H"), command);
	strictEqual(call.args?.note, `${"n".repeat(400)}… (900 chars)`);

	// The extension prompt gate passes the call on; its arguments cross only under tool-args.
	const source = path.join(scratch.dir, "source");
	const workspace = path.join(scratch.dir, "workspace");
	mkdirSync(source);
	mkdirSync(workspace);
	const events: ExtensionHookEvent[] = [];
	const bridge = createExtensionRuntimeHookBridge();
	bridge.bind({
		hook: async (_id, event) => {
			events.push(event);
			return { kind: "ok", effects: [] };
		},
		notify: () => {},
	});
	for (const [id, access] of [
		["desk", []],
		["ledger", ["tool-args"]],
	] as const) {
		const dir = path.join(source, id);
		mkdirSync(dir);
		writeFileSync(
			path.join(dir, "pancode-extension.json"),
			JSON.stringify({
				id,
				name: id,
				version: "1.0.0",
				description: "Reads why a continuation started",
				runtime: {
					api: 2,
					entrypoint: "extension.mjs",
					access,
					hooks: [{ on: "prompt_submit", timeoutMs: 1000, onTimeout: "pass", onError: "pass" }],
				},
			}),
		);
		writeFileSync(path.join(dir, "extension.mjs"), "export default () => {};\n");
		ok(installExtension(dir, { cwd: workspace, scope: "user" }).extension?.loadable);
	}
	const gate = buildExtensionPromptGate(listInstalledExtensions(readServedPlugins, workspace, { all: true }), bridge, {
		generation: 1,
		recordReceipt: () => {},
	});
	ok(continuation);
	await gate.run(continuation.typed, true, continuation.origin);
	const { args: _args, ...withoutArgs } = call;
	const byAccess = events.map((event) => (event as { lastToolCall?: { args?: unknown } }).lastToolCall);
	strictEqual(byAccess.length, 2);
	deepStrictEqual(
		byAccess.find((entry) => entry?.args === undefined),
		withoutArgs,
	);
	deepStrictEqual(
		byAccess.find((entry) => entry?.args !== undefined),
		call,
	);
	ok(events.every((event) => event.point === "prompt_submit" && event.origin === "continuation"));
	events.length = 0;
	await gate.run(operator?.typed ?? "", true, operator?.origin);
	ok(events.every((event) => event.point === "prompt_submit" && !("lastToolCall" in event)));
});

test("a turn declared through finish is never continued: no required-tool round, no yolo continuation (FX-38)", async (t) => {
	const scratch = await isolatePancodeEnv("pancode-continuation-declared-");
	t.after(() => scratch.restore());
	const { submitted, decisions } = await stoppedTurn(scratch.dir, "declared");
	// The pending require_tool asked for no further request, and the tool budget it crossed resubmitted nothing.
	deepStrictEqual(decisions, [undefined]);
	strictEqual(submitted.length, 1);
	strictEqual(submitted[0]?.origin.origin, "operator");

	// A queued operator message carries the run past the declared turn: that turn still settles (its terminal row is
	// written before the handed-over message), and the declaration does not outlive it, so the undeclared next turn
	// still takes its required-tool round.
	const handover = await stoppedTurn(scratch.dir, "handover");
	deepStrictEqual(handover.decisions, [undefined, { action: "continue" }]);
	const rowOf = (match: (payload: Record<string, unknown>) => boolean) =>
		handover.entries.findIndex(
			(entry) => entry.kind === "message" && match((entry as { payload: Record<string, unknown> }).payload ?? {}),
		);
	const terminal = rowOf((payload) => payload.terminalToolResult === true && payload.toolCallId === "call-f");
	const followUp = rowOf((payload) => payload.text === "also update the notes");
	ok(terminal >= 0 && followUp > terminal, `terminal row ${terminal}, follow-up row ${followUp}`);
});

test("a bare finish records its declaration and asks for the reply, counted on turn.settled; the reply ends the turn declared (#316)", async (t) => {
	const scratch = await isolatePancodeEnv("pancode-continuation-bare-");
	t.after(() => scratch.restore());
	const { submitted, decisions, gates, sealed, entries, turns } = await stoppedTurn(scratch.dir, "bare");
	strictEqual(submitted[1]?.origin.origin, "continuation");
	const asked = `completion declared: done\n${FINISH_REPLY_REQUEST}\n`;
	deepStrictEqual(gates, [asked, asked, asked]);
	// CLI-P50: every bare finish journals on the turn.settled of the run that made them, keyed like the run's calls.
	deepStrictEqual(
		turns.map((turn) => turn.bareFinishRefusals ?? 0),
		[0, 3],
		JSON.stringify(turns),
	);
	// The first call was not wasted: the turn is declared, and the reply after it asks for no further round.
	strictEqual(sealed?.declared, true);
	strictEqual(sealed?.claimed, "done");
	deepStrictEqual(decisions, [undefined]);
	strictEqual(submitted.length, 2);
	// Bare finishes are ordinary rows, never hidden as protocolRetry.
	const retries = entries.flatMap((entry) => {
		const payload = (entry as { payload?: { toolCallId?: string; protocolRetry?: boolean } }).payload;
		return entry.kind === "message" && entry.role === "tool_result" && payload?.protocolRetry === true
			? [payload.toolCallId]
			: [];
	});
	deepStrictEqual(retries, []);
});

test("repeated bare finish with reworded summaries ends undeclared on abort within the repeat-detector bound (attended and headless)", async (t) => {
	for (const headless of [false, true] as const) {
		const scratch = await isolatePancodeEnv(`pancode-bare-finish-bound-${headless ? "headless" : "attended"}-`);
		const faux = registerEngineFauxProvider({
			api: `bare-finish-bound-${headless ? "headless" : "attended"}`,
			models: [{ id: "chat" }],
			tokensPerSecond: 0,
		});
		try {
			const journals = createSessionJournals(pancodeStateDir(), () => {
				throw new Error("fixture journal unavailable");
			});
			const entries: SessionEntry[] = [];
			let leaf: string | null = null;
			const session = {
				current: () => ({ id: `bare-finish-${headless ? "h" : "a"}`, cwd: scratch.dir, cwdHash: "bare-finish-repo" }),
				tree: () => ({ leafId: leaf }),
				pendingCreate: () => null,
				leafId: () => leaf,
				append(turn: TurnInput) {
					const id = turn.id ?? `turn-${entries.length + 1}`;
					leaf = id;
					entries.push({
						kind: "message",
						turnId: id,
						parentTurnId: turn.parentId,
						timestamp: new Date().toISOString(),
						role: turn.kind,
						payload: turn.payload,
					} as SessionEntry);
					return { id };
				},
				appendEntry(entry: Parameters<SessionContract["appendEntry"]>[0]) {
					const row = {
						...entry,
						turnId: `entry-${entries.length + 1}`,
						timestamp: new Date().toISOString(),
					} as SessionEntry;
					entries.push(row);
					return row;
				},
			} as unknown as SessionContract;

			let requests = 0;
			const finish = (index: number) => ({
				type: "toolCall" as const,
				id: `fin-${index}`,
				name: "finish",
				arguments: { state: "partly_done", unverified: [`reworded summary ${index}`] },
			});
			faux.setResponses(
				Array.from({ length: 20 }, () => () => fauxAssistantMessage(finish(++requests), { stopReason: "toolUse" })),
			);

			const capabilities = { chat: true, tools: true, reasoning: false, contextWindow: 131072, maxTokens: 8192 };
			const runtime = {
				id: "fixture",
				displayName: "Fixture",
				kind: "http",
				tier: "cloud",
				apiFamily: "openai-completions",
				auth: "none",
				defaultCapabilities: capabilities,
				synthesizeModel: (_target: unknown, id: string) => faux.getModel(id),
			} as unknown as RuntimeDescriptor;
			const connection = {
				id: "chat-target",
				runtime: "fixture",
				url: "https://chat.invalid/v1",
				defaultModel: "chat",
				capabilities: { contextWindow: 131072 },
			};
			const providers = {
				list: () => [
					{
						connection,
						runtime,
						available: true,
						capabilities,
						discoveredModels: ["chat"],
						discoveredModelsSource: "probe",
						probeCapabilities: null,
					},
				],
				getConnection: () => connection,
				getRuntime: () => runtime,
				getDetectedReasoning: () => false,
			} as unknown as ProvidersContract;
			const settings = structuredClone(DEFAULT_SETTINGS);
			settings.chat.connection = connection.id;
			settings.chat.model = "chat";
			settings.chat.thinkingLevel = "off";
			settings.chat.prewarm = false;

			const bus = createTelemetryHub();
			const guard = createLoopGuardRegistration({
				safety: loopSafety(),
				bus,
				turnBlockBudget: INTERACTIVE_LOOP_BLOCK_BUDGET,
				sameCallBlockLimit: INTERACTIVE_SAME_CALL_BLOCK_LIMIT,
				turnSynthesisLockout: true,
			});
			const middleware = createMiddlewareBundle({ registrations: [guard] }).contract;
			const toolRegistry = createRegistry({ safety: createWorkerSafety(), middleware });
			toolRegistry.register(finishTool);

			const settledTurns: Array<{
				bareFinishRefusals?: number;
				noAnswer?: string;
				terminal?: { cause?: string };
			}> = [];
			const unsub = telemetryHub().subscribe("turn.settled", (payload: unknown) => {
				settledTurns.push(payload as { bareFinishRefusals?: number; noAnswer?: string; terminal?: { cause?: string } });
			});
			let finalMessages: AgentMessage[] = [];
			const loop = createChatLoop({
				...(headless ? { headless: true } : {}),
				getSettings: () => settings,
				providers,
				knownConnections: () => new Set([connection.id]),
				session,
				bus,
				readSessionEntries: () => entries,
				toolRegistry,
				middleware,
				telemetry: { acquireTelemetrySession: journals.acquire } as unknown as TelemetryContract,
				createAgent: (options) => createEngineAgent(options),
				prompts: {
					inputEpoch: () => 0,
					compileSessionPrompt: async () => ({
						systemPrompt: "fixture prompt",
						systemPromptHash: "fixture",
						tokenEstimate: 1,
						sections: [],
						fragmentManifest: [],
					}),
				} as unknown as PromptsContract,
			});
			const unsubStop = subscribeLoopGuardStop(bus, loop);
			loop.onEvent((event) => {
				if (event.type === "agent_end") finalMessages = [...event.messages];
			});
			try {
				await loop.submit("finish without replying");
				await loop.whenSettled();
				// Exact repeat-detector bound: 2 bare finishes that ask for the reply + 2 repeat blocks (entering synthesis
				// lockout) + 2 lockout denials + 1 backstop stop = 7 requests, never the 60-call budget.
				strictEqual(requests, 7, `headless=${headless}: expected 7 requests, got ${requests}`);
				// #316: the backstop cancelled the run before any reply, so no pending claim is sealed.
				strictEqual(loop.lastTurnCompletion?.()?.declared, false, `headless=${headless}`);
				strictEqual(settledTurns.at(-1)?.bareFinishRefusals, 2, `headless=${headless}: ${JSON.stringify(settledTurns)}`);
				strictEqual(settledTurns.at(-1)?.terminal?.cause, "loop_guard", `headless=${headless}`);
				// The last model response before the backstop abort classifies as finish_without_reply.
				deepStrictEqual(
					classifyTurnEnding(finalMessages.slice(0, -1)),
					{ kind: "no_answer", cause: "finish_without_reply", toolsRan: 0 },
					`headless=${headless}`,
				);
				// Bare finishes are visible rows, never marked protocolRetry.
				const retries = entries.filter(
					(entry) =>
						entry.kind === "message" &&
						entry.role === "tool_result" &&
						(entry as { payload?: { protocolRetry?: boolean } }).payload?.protocolRetry === true,
				);
				deepStrictEqual(retries, [], `headless=${headless}`);

				// A fresh turn cannot inherit the cancelled declaration. A fresh finish seals the same claim
				// in one request beside a reply, or two with the reply following the tool result.
				const reply = { type: "text" as const, text: "The checks are still outstanding." };
				for (const [responses, claimed] of [
					[[fauxAssistantMessage(reply)], null],
					[[fauxAssistantMessage([reply, finish(21)], { stopReason: "toolUse" })], "partly_done"],
					[[fauxAssistantMessage(finish(22), { stopReason: "toolUse" }), fauxAssistantMessage(reply)], "partly_done"],
				] as const) {
					requests = 0;
					faux.setResponses(
						responses.map((response) => () => {
							requests++;
							return response;
						}),
					);
					await loop.submit("Report status.");
					await loop.whenSettled();
					strictEqual(requests, responses.length);
					strictEqual(loop.lastTurnCompletion?.()?.claimed, claimed);
				}
			} finally {
				unsubStop();
				loop.dispose();
				await loop.whenSettled();
				unsub();
				await journals.flush();
			}
		} finally {
			faux.unregister();
			scratch.restore();
		}
	}
	void t;
});

test("a headless turn has replied only when its answer has a reply, read through the turn runtime (CLI-P49)", async (t) => {
	const scratch = await isolatePancodeEnv("pancode-continuation-headless-reply-");
	t.after(() => scratch.restore());
	// Narration beside a read is no reply, so the bare finish after it asks for one.
	const asked = [`completion declared: done\n${FINISH_REPLY_REQUEST}\n`];
	deepStrictEqual((await stoppedTurn(scratch.dir, "narrated")).gates, asked);
	// A continuation's prompt starts the turn the answer is read from, so the reply before it no longer counts.
	const continued = await stoppedTurn(scratch.dir, "continued");
	strictEqual(continued.submitted[1]?.origin.origin, "continuation");
	deepStrictEqual(continued.gates, asked);
});

test("yolo continuations of one operator prompt share its finish round and nudges (FX-41)", async (t) => {
	const scratch = await isolatePancodeEnv("pancode-continuation-rounds-");
	t.after(() => scratch.restore());
	const { submitted, decisions } = await stoppedTurn(scratch.dir, "rounds");
	deepStrictEqual(
		submitted.map((input) => input.origin.origin),
		["operator", "continuation", "continuation"],
	);
	// The first continuation of a headless prompt that did work and ended undeclared takes the one finish round; the
	// next continuation of the same prompt does not take another.
	deepStrictEqual(decisions, [{ action: "continue" }, undefined]);

	const caps = new ContinuationState();
	ok(caps.request());
	ok(caps.request("verification"));
	caps.takeRequest();
	caps.beginPrompt({ requestContinuation: false, yoloContinuation: true });
	strictEqual(caps.request(), false);
	strictEqual(caps.request("verification"), false);
	caps.beginPrompt({ requestContinuation: false, yoloContinuation: false });
	ok(caps.request());
});
