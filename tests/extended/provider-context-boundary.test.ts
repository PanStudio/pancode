// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import openRouterRuntime from "../../src/domains/providers/runtimes/cloud/openrouter.js";
import { serializeConversation } from "../../src/domains/session/compaction/branch-summary.js";
import { estimateTokens } from "../../src/domains/session/compaction/tokens.js";
import type { BashExecutionEntry } from "../../src/domains/session/entries.js";
import { callSettlementFromMessage } from "../../src/domains/telemetry/call-facts.js";
import {
	engineRetryDelayMs,
	isEngineContextOverflow,
	isEngineRetryableAssistantError,
	streamSimple,
} from "../../src/engine/ai.js";
import { openAICompletionsApiProvider } from "../../src/engine/apis/openai-completions.js";
import { findEngineEnvKeys, getEngineEnvApiKey } from "../../src/engine/env-api-keys.js";
import type { AgentMessage, EngineModel } from "../../src/engine/types.js";
import {
	assistantSessionPayload,
	estimatedUsageForInterruptedTurn,
	terminalFailureFromAssistantMessage,
} from "../../src/session-control/chat-loop/messages.js";
import { buildReplayAgentMessagesFromTurns } from "../../src/session-control/session-replay-messages.js";

function bashEntry(
	id: string,
	command: string,
	output: string,
	excludeFromContext: boolean,
	parentTurnId: string | null,
): BashExecutionEntry {
	return {
		kind: "bashExecution",
		turnId: id,
		parentTurnId,
		timestamp: `2026-06-08T00:00:${id}.000Z`,
		command,
		output,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		excludeFromContext,
	};
}

function messageText(messages: ReadonlyArray<unknown>): string {
	const parts: string[] = [];
	for (const message of messages) {
		if (!message || typeof message !== "object") continue;
		const content = (message as { content?: unknown }).content;
		if (typeof content === "string") parts.push(content);
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			if (block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string") {
				parts.push((block as { text: string }).text);
			}
		}
	}
	return parts.join("\n");
}

describe("operator-private provider context boundary", () => {
	it("keeps !! command and output bytes out of replay, compaction, and accounting", () => {
		const visible = bashEntry("01", "printf visible-command", "visible-output", false, null);
		const privateEntry = bashEntry("02", "printf operator-private-command", "operator-private-output", true, "01");
		const entries = [visible, privateEntry];

		const replay = messageText(buildReplayAgentMessagesFromTurns(entries));
		const compaction = serializeConversation(entries);
		for (const providerInput of [replay, compaction]) {
			ok(providerInput.includes(visible.command));
			ok(providerInput.includes(visible.output));
			strictEqual(providerInput.includes(privateEntry.command), false);
			strictEqual(providerInput.includes(privateEntry.output), false);
		}
		ok(estimateTokens(visible) > 0);
		strictEqual(estimateTokens(privateEntry), 0);
	});

	it("omits assistant thinking blocks from compaction serialization while keeping text and tool calls (C571)", () => {
		const serialized = serializeConversation([
			{
				kind: "message",
				turnId: "01",
				parentTurnId: null,
				timestamp: "2026-04-12T00:00:00.000Z",
				role: "assistant",
				payload: {
					thinking: "explicit internal scratchpad",
					content: [
						{ type: "thinking", thinking: "chain-of-thought reasoning block" },
						{ type: "text", text: "visible assistant answer" },
						{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } },
					],
				},
			},
		]);
		strictEqual(serialized.includes("Assistant thinking"), false);
		strictEqual(serialized.includes("explicit internal scratchpad"), false);
		strictEqual(serialized.includes("chain-of-thought reasoning block"), false);
		ok(serialized.includes("[Assistant]: visible assistant answer"));
		ok(serialized.includes("[Assistant tool calls]: read("));
	});
});

describe("Pi provider metadata across PanCode persistence", () => {
	it("replays historical thinking effort through Pi's native Anthropic request builder", async () => {
		const model: EngineModel = {
			id: "claude-fable-5-1",
			name: "fixture",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://provider.invalid",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32768,
			maxTokens: 4096,
			compat: { supportsMidConvoEffort: true, forceAdaptiveThinking: true },
		};
		const entries = ["high", "medium"].map((effort, index) => {
			const message: AgentMessage = {
				role: "assistant",
				api: "anthropic-messages",
				provider: "anthropic",
				model: model.id,
				providerThinkingLevel: effort,
				content: [{ type: "text", text: `response ${index}` }],
				stopReason: "stop",
				timestamp: index,
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			return {
				kind: "message" as const,
				role: "assistant" as const,
				turnId: `turn-${index}`,
				parentTurnId: index === 0 ? null : "turn-0",
				timestamp: new Date(index).toISOString(),
				payload: JSON.parse(JSON.stringify(assistantSessionPayload(message, null))),
			};
		});
		const replay = buildReplayAgentMessagesFromTurns(entries).filter((message) => message.role === "assistant");
		strictEqual(replay.length, 2);
		let request: { messages: Array<{ output_config?: { effort?: string } }> } | undefined;
		const capture = new Error("request captured before network I/O");
		const stream = streamSimple(
			model,
			{
				messages: [
					{ role: "user", content: "first request", timestamp: 0 },
					...replay.slice(0, 1),
					{ role: "user", content: "second request", timestamp: 1 },
					...replay.slice(1),
					{ role: "user", content: "continue", timestamp: 2 },
				],
			},
			{
				apiKey: "fixture-key",
				reasoning: "high",
				onPayload(payload) {
					request = payload as typeof request;
					throw capture;
				},
			},
		);
		for await (const _event of stream) {
			/* Drain the capture failure without sending a request. */
		}
		ok(request, "Pi must reach request assembly before the test aborts it");
		deepStrictEqual(
			request.messages.flatMap((message) => (message.output_config ? [message.output_config.effort] : [])),
			["high", "medium", "high"],
			"historical turns retain their own effort before the active effort marker",
		);
	});

	it("discovers Qwen Token Plan credentials through the same per-plan and region conventions as Pi 1.7.0", () => {
		const cases = [
			["qwen-token-plan", "QWEN_TOKEN_PLAN_TEAM_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"],
			["qwen-token-plan-cn", "QWEN_TOKEN_PLAN_TEAM_CN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY"],
			["qwen-token-plan-individual", "QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"],
			["qwen-token-plan-individual-cn", "QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY"],
		] as const;
		for (const [provider, planVar, regionVar] of cases) {
			const sharedOnly = { [regionVar]: "shared-key" };
			deepStrictEqual(findEngineEnvKeys(provider, sharedOnly), [regionVar]);
			strictEqual(getEngineEnvApiKey(provider, sharedOnly), "shared-key");

			const planOnly = { [planVar]: "plan-key" };
			deepStrictEqual(findEngineEnvKeys(provider, planOnly), [planVar]);
			strictEqual(getEngineEnvApiKey(provider, planOnly), "plan-key");

			const both = { [planVar]: "plan-key", [regionVar]: "shared-key" };
			deepStrictEqual(findEngineEnvKeys(provider, both), [planVar, regionVar]);
			strictEqual(getEngineEnvApiKey(provider, both), "plan-key");
		}
	});
});

it("inherits Pi 0.87.1 overflow, transient-error classification and Meta environment keys", () => {
	strictEqual(isEngineContextOverflow("prompt too long"), true);
	strictEqual(isEngineRetryableAssistantError("520 unknown error"), true);
	strictEqual(isEngineRetryableAssistantError("503 Service Unavailable"), true);
	strictEqual(isEngineRetryableAssistantError("insufficient_quota"), false);
	deepStrictEqual(
		[1, 2, 3, 1024].map((attempt) => engineRetryDelayMs(2000, 60000, attempt)),
		[2000, 4000, 8000, 60000],
	);
	deepStrictEqual(findEngineEnvKeys("meta", { META_API_KEY: "fixture" }), ["META_API_KEY"]);
	strictEqual(getEngineEnvApiKey("meta", { META_API_KEY: "fixture" }), "fixture");
});

it("preserves mid-conversation system messages through PanCode's native completions adapter", async () => {
	const { registerPancodeApiProviders } = await import("../../src/engine/apis/index.js");
	registerPancodeApiProviders();
	const model: EngineModel = {
		id: "fixture",
		name: "fixture",
		api: "openai-completions",
		provider: "fixture",
		baseUrl: "https://provider.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 32768,
		maxTokens: 4096,
		compat: { supportsMidConvoSystemMessages: true },
	};
	let payload: { messages: Array<{ role: string; content: string }> } | undefined;
	const events = streamSimple(
		model,
		{
			messages: [
				{ role: "system", content: "base policy", timestamp: 0 },
				{ role: "user", content: "task", timestamp: 1 },
				{ role: "system", content: "updated policy", timestamp: 2 },
				{ role: "user", content: "continue", timestamp: 3 },
			],
		},
		{
			apiKey: "fixture",
			onPayload(value) {
				payload = value as typeof payload;
				throw new Error("captured before network");
			},
		},
	);
	await events.result();
	ok(payload);
	deepStrictEqual(
		payload.messages.filter(({ role }) => role === "system").map(({ content }) => content),
		["base policy", "updated policy"],
	);
});

it("persisted assistant usage distinguishes unsent calls from measured zero (#434)", () => {
	const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } };
	const base = { role: "assistant", content: [{ type: "text", text: "cancelled" }], stopReason: "aborted", usage };
	for (const marker of [{ callInvoked: false }, { usage: { ...usage, callInvoked: false } }]) {
		const message = { ...base, ...marker, estimatedUsage: { totalTokens: 10 } } as unknown as AgentMessage;
		const payload = JSON.parse(JSON.stringify(assistantSessionPayload(message, null)));
		strictEqual(payload.usage, null);
		strictEqual(payload.callInvoked, false);
		strictEqual(payload.estimatedUsage, undefined);
		strictEqual(estimatedUsageForInterruptedTurn(message, 100), null);
	}
	const reported = { ...base, stopReason: "stop", usage: { ...usage, callInvoked: true, usageObserved: true } };
	deepStrictEqual(assistantSessionPayload(reported as unknown as AgentMessage, null).usage, reported.usage);
});

it("persists OpenRouter's native finish reason behind a reasoning-only stop (R19)", async () => {
	const model = openRouterRuntime.synthesizeModel(
		{ id: "openrouter", runtime: "openrouter", defaultModel: "google/gemini-3-pro" },
		"google/gemini-3-pro",
		null,
	) as unknown as Parameters<typeof openAICompletionsApiProvider.streamSimple>[0];
	const chunk = (choice: Record<string, unknown>) =>
		`data: ${JSON.stringify({ id: "gen-1", model: "google/gemini-3-pro", choices: [{ index: 0, ...choice }] })}\n\n`;
	const body = [
		chunk({ delta: { role: "assistant", reasoning: "thinking it over" } }),
		chunk({ delta: {}, finish_reason: "stop", native_finish_reason: "MALFORMED_RESPONSE" }),
		"data: [DONE]\n\n",
	].join("");
	let message: AgentMessage | undefined;
	for await (const event of openAICompletionsApiProvider.streamSimple(
		model,
		{ messages: [{ role: "user", content: "hello", timestamp: 0 }] } as never,
		{
			apiKey: "test-key",
			fetch: async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
		},
	)) {
		if (event.type === "done") message = event.message as AgentMessage;
		if (event.type === "error") message = event.error as AgentMessage;
	}
	const failure = terminalFailureFromAssistantMessage(message);
	ok(message && failure, "a reasoning-only MALFORMED_RESPONSE stop ends as a failure");
	const payload = assistantSessionPayload(message, failure);
	strictEqual(payload.rawStopReason, "stop.MALFORMED_RESPONSE");
	strictEqual(payload.stopReason, "error");
	strictEqual(callSettlementFromMessage(message, "connection-rates").stop.detail, "stop.MALFORMED_RESPONSE");
});
