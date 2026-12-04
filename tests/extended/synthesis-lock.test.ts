// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { engineStreamSimple } from "../../src/engine/api-registry.js";
import {
	isLockedSynthesisFallbackOnly,
	LOCKED_SYNTHESIS_REPROMPT_TOOL,
	lockedSynthesisFallbackText,
	lockedSynthesisRepromptMessages,
	sanitizeLockedSynthesisMessage,
	withLockedSynthesisDirective,
} from "../../src/engine/loop-guard-synthesis.js";
import {
	applyToolRounds,
	type ControlledRequest,
	streamToolRound,
	type ToolRound,
} from "../../src/engine/provider-payload.js";
import type { AgentMessage, EngineModel } from "../../src/engine/types.js";

const model = {
	id: "m",
	provider: "llamacpp",
	api: "openai-completions",
	baseUrl: "http://127.0.0.1:1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32768,
	maxTokens: 4096,
} as unknown as EngineModel;
const anthropicModel = {
	...model,
	provider: "anthropic",
	api: "anthropic-messages",
	baseUrl: "https://provider.invalid",
} as unknown as EngineModel;
const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const userTurn = { role: "user" as const, content: "hi", timestamp: 1 };
const readHistory: Parameters<typeof applyToolRounds>[1]["messages"] = [
	userTurn,
	{
		role: "assistant",
		content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } }],
		api: "openai-completions",
		provider: "llamacpp",
		model: "m",
		usage,
		stopReason: "toolUse",
		timestamp: 2,
	},
	{
		role: "toolResult",
		toolCallId: "call_1",
		toolName: "read",
		content: [{ type: "text", text: "export {};" }],
		isError: false,
		timestamp: 3,
	},
];

/** The wire body Pi's serializer builds for one controlled request; the hook stops before any network I/O. */
async function captureRequestWire(
	target: EngineModel,
	controlled: ControlledRequest,
): Promise<Record<string, unknown>> {
	let body: Record<string, unknown> = {};
	await engineStreamSimple(target, controlled.context, {
		...controlled.options,
		onPayload: async (payload, current) => {
			// Run the round's own payload edit, as the provider adapter does before sending.
			const edited = (await controlled.options?.onPayload?.(payload, current)) ?? payload;
			body = structuredClone(edited) as Record<string, unknown>;
			throw new Error("captured before network I/O");
		},
	}).result();
	return body;
}

/** The wire body Pi's serializer builds for a controlled round; the hook stops before any network I/O. */
async function roundWire(
	target: EngineModel,
	rounds: readonly ToolRound[],
	messages: Parameters<typeof applyToolRounds>[1]["messages"] = [userTurn],
	options: {
		tools?: Parameters<typeof applyToolRounds>[1]["tools"];
		streamOptions?: Parameters<typeof applyToolRounds>[2];
	} = {},
): Promise<Record<string, unknown>> {
	const controlled = applyToolRounds(
		target,
		{
			systemPrompt: "lock",
			tools: options.tools ?? [{ name: "read", description: "read", parameters: Type.Object({ path: Type.String() }) }],
			messages,
		},
		{ apiKey: "fixture", ...options.streamOptions },
		rounds,
	);
	return captureRequestWire(target, controlled);
}

describe("worker synthesis lock", () => {
	it("retires earlier tool-use guidance without replacing task or safety instructions", () => {
		const original = "Honor read-only authority. Use read for citations.";
		const shape = '{"findings":[],"needsSplit":false,"proposedSubtasks":[]}';
		const sent = withLockedSynthesisDirective({ systemPrompt: original, messages: readHistory }, shape);
		strictEqual(sent.systemPrompt, original, "the system prompt keeps the work phase's bytes");
		deepStrictEqual(sent.messages.slice(0, -1), readHistory.slice(0, -1));
		const tail = JSON.stringify(sent.messages.at(-1));
		ok(tail.includes("Earlier instructions to use tools apply only to the completed tool phase"));
		ok(tail.includes("Do not invent missing evidence"));
		ok(tail.includes(`Required terminal result: ${JSON.stringify(shape).slice(1, -1)}`));
	});

	it("keeps tools with auto on completions synthesis locks, retries once stripped on a mixed tool reply, and preserves schema-only, history-only and Anthropic behavior", async () => {
		const readTool = { name: "read", description: "read", parameters: Type.Object({ path: Type.String() }) };
		const lockContext = { systemPrompt: "lock", tools: [readTool], messages: readHistory };
		const runLocked = async (
			replies: Array<{
				stopReason: "stop" | "toolUse" | "aborted" | "error";
				text?: string;
				toolCall?: boolean;
			}>,
		) => {
			const controlled = applyToolRounds(model, lockContext, { apiKey: "fixture" }, [{ kind: "tools-removed" }]);
			const wires: Array<Record<string, unknown>> = [];
			const observedRetries: unknown[] = [];
			const seenEvents: string[] = [];
			let index = 0;
			const stream = streamToolRound(
				model,
				controlled,
				(attempt) => {
					const replySpec = replies[index++];
					ok(replySpec, "unexpected extra attempt");
					const out = createAssistantMessageEventStream();
					void captureRequestWire(model, attempt).then((wire) => {
						wires.push(wire);
						const content: Array<Record<string, unknown>> = [];
						if (replySpec.text !== undefined) content.push({ type: "text", text: replySpec.text });
						if (replySpec.toolCall) content.push({ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } });
						const message = {
							role: "assistant" as const,
							content,
							api: model.api,
							provider: model.provider,
							model: model.id,
							usage,
							stopReason: replySpec.stopReason,
							timestamp: 10,
						};
						out.push({ type: "start", partial: message as never });
						if (replySpec.text !== undefined) {
							out.push({ type: "text_delta", contentIndex: 0, delta: replySpec.text, partial: message as never });
						}
						if (replySpec.stopReason === "error" || replySpec.stopReason === "aborted") {
							out.push({ type: "error", reason: replySpec.stopReason, error: message as never });
						} else {
							out.push({ type: "done", reason: replySpec.stopReason, message: message as never });
						}
						out.end(message as never);
					});
					return out;
				},
				model.provider,
				(discarded) => observedRetries.push(discarded),
			);
			for await (const event of stream) {
				if (event.type === "text_delta") seenEvents.push(event.delta);
			}
			const result = await stream.result();
			return { wires, observedRetries, seenEvents, result };
		};

		// 1. Compliant pass-through keeps identical tool declarations with tool_choice "auto" and makes one call.
		const compliant = await runLocked([{ stopReason: "stop", text: "Final synthesis." }]);
		strictEqual(compliant.wires.length, 1);
		deepStrictEqual(
			(compliant.wires[0]?.tools as Array<{ function: { name: string } }>).map((entry) => entry.function.name),
			["read"],
		);
		strictEqual(compliant.wires[0]?.tool_choice, "auto");
		strictEqual(compliant.observedRetries.length, 0);
		deepStrictEqual(compliant.seenEvents, ["Final synthesis."]);

		// 2. Mixed text + toolCall reply is discarded whole (no leaked events), metered, and retried once stripped.
		const retried = await runLocked([
			{ stopReason: "toolUse", text: "Leaked preamble ", toolCall: true },
			{ stopReason: "stop", text: "Clean stripped synthesis." },
		]);
		strictEqual(retried.wires.length, 2);
		deepStrictEqual(
			(retried.wires[0]?.tools as Array<{ function: { name: string } }>).map((entry) => entry.function.name),
			["read"],
		);
		strictEqual(retried.wires[0]?.tool_choice, "auto");
		strictEqual("tools" in (retried.wires[1] ?? {}), false);
		strictEqual("tool_choice" in (retried.wires[1] ?? {}), false);
		strictEqual(retried.observedRetries.length, 1);
		deepStrictEqual(retried.seenEvents, ["Clean stripped synthesis."]);
		deepStrictEqual(
			((retried.result as unknown as { toolRounds?: Array<{ attempt: number; choice: unknown }> }).toolRounds ?? []).map(
				(r) => ({ attempt: r.attempt, choice: r.choice }),
			),
			[
				{ attempt: 0, choice: "auto" },
				{ attempt: 1, choice: null },
			],
		);

		// 3. Aborted reply carrying a toolCall is never retried.
		const aborted = await runLocked([{ stopReason: "aborted", text: "partial", toolCall: true }]);
		strictEqual(aborted.wires.length, 1);
		strictEqual(aborted.observedRetries.length, 0);

		// 4. Schema-only (response_format) and history-only (no declared tools) keep the direct stripped wire shape.
		const schemaOnly = await roundWire(model, [{ kind: "tools-removed" }], readHistory, {
			streamOptions: {
				samplingParams: {
					response_format: { type: "json_schema", json_schema: { name: "r", schema: { type: "object" } } },
				},
			} as Parameters<typeof applyToolRounds>[2],
		});
		strictEqual("tools" in schemaOnly, false);
		strictEqual("tool_choice" in schemaOnly, false);
		const historyOnly = await roundWire(model, [{ kind: "tools-removed" }], readHistory, { tools: [] });
		strictEqual("tools" in historyOnly, false);
		strictEqual("tool_choice" in historyOnly, false);

		// 5. Anthropic stays unchanged on tool_choice none with declarations kept.
		const anthropic = await roundWire(anthropicModel, [{ kind: "tools-removed" }]);
		deepStrictEqual(
			(anthropic.tools as Array<{ name: string }>).map((entry) => entry.name),
			["read"],
		);
		deepStrictEqual(anthropic.tool_choice, { type: "none" });
	});

	it("keeps the schemas and sends the string tool_choice none for a middleware lock", async () => {
		// The `lock_tools` middleware effect and the interactive synthesis lockout
		// route here instead of the strip, and on a generic OpenAI-compatible
		// server the spelling has to be the string: LM Studio and llama.cpp answer
		// HTTP 400 on the object form ("Invalid tool_choice type: 'object'"), and
		// "auto" would leave the turn calling tools past the lockout with nothing
		// failing loudly.
		const locked = await roundWire(model, [{ kind: "text-only" }]);
		strictEqual((locked.tools as unknown[]).length, 1);
		strictEqual(locked.tool_choice, "none");
	});

	it("recognizes a markup-only locked reply and shapes one paired re-prompt", () => {
		const message = {
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: '<tool_call>\n{"name":"read","arguments":{"path":"a.ts"}}\n</tool_call>' }],
		} as unknown as AgentMessage;
		strictEqual(sanitizeLockedSynthesisMessage(message), true);
		strictEqual(isLockedSynthesisFallbackOnly(message), true);
		const prose = {
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: "The parser trims values." }],
		} as unknown as AgentMessage;
		strictEqual(isLockedSynthesisFallbackOnly(prose), false);
		ok(lockedSynthesisFallbackText().length > 0);
		const pair = lockedSynthesisRepromptMessages(1, { provider: "llamacpp", api: "openai-completions", model: "m" });
		strictEqual(pair.length, 2);
		const [call, result] = pair as unknown as [Record<string, unknown>, Record<string, unknown>];
		strictEqual(call.role, "assistant");
		strictEqual((call.content as Array<{ name: string }>)[0]?.name, LOCKED_SYNTHESIS_REPROMPT_TOOL);
		strictEqual(result.role, "toolResult");
		strictEqual(result.toolCallId, (call.content as Array<{ id: string }>)[0]?.id);
		const shape = '{"findings":[],"needsSplit":false,"proposedSubtasks":[]}';
		const constrained = lockedSynthesisRepromptMessages(
			1,
			{ provider: "llamacpp", api: "openai-completions", model: "m" },
			shape,
		);
		const repair = JSON.stringify(constrained[1]);
		ok(repair.includes("required result format"));
		ok(repair.includes(JSON.stringify(shape).slice(1, -1)));
		ok(repair.includes("tool calls are disabled"));
	});
});
