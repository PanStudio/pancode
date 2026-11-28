// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, it } from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import { validateSettings } from "../../src/core/settings-validate.js";
import { resolveContextWindowDetails } from "../../src/domains/providers/runtime-resolution.js";
import ollamaRuntime from "../../src/domains/providers/runtimes/local-native/ollama.js";
import type { ConnectionDescriptor } from "../../src/domains/providers/types/connection-descriptor.js";
import { ollamaNativeApiProvider } from "../../src/engine/apis/ollama-native.js";
import { closeServer, readRequestBody } from "../harness/openai-compat-fixture.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

let env: IsolatedPancodeEnv;
const servers: ReturnType<typeof createServer>[] = [];

beforeEach(async () => {
	env = await isolatePancodeEnv("ollama-num-ctx-");
});

afterEach(async () => {
	await Promise.all(servers.splice(0).map(closeServer));
	env.restore();
});

const MODEL = "qwen3:30b-a3b-instruct";

/** An Ollama that records every `/api/chat` body and answers with one done line. */
async function ollama(): Promise<{
	url: string;
	chats: Array<{ options?: Record<string, unknown>; messages?: Array<Record<string, unknown>> }>;
}> {
	const chats: Array<{ options?: Record<string, unknown>; messages?: Array<Record<string, unknown>> }> = [];
	const server = createServer(async (req, res) => {
		res.setHeader("content-type", "application/json");
		if (req.url === "/api/ps") return res.end(JSON.stringify({ models: [] }));
		chats.push(JSON.parse(await readRequestBody(req)));
		res.end(`${JSON.stringify({ model: MODEL, message: { role: "assistant", content: "ok" }, done: true })}\n`);
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, chats };
}

async function chat(connection: ConnectionDescriptor): Promise<void> {
	const model = ollamaRuntime.synthesizeModel?.(connection, MODEL, null) as Model<"ollama-native">;
	const result = await ollamaNativeApiProvider
		.stream(model, { messages: [{ role: "user", content: "hello", timestamp: 0 }] })
		.result();
	strictEqual(result.stopReason, "stop");
}

it("sends a configured numCtx as options.num_ctx", async () => {
	const server = await ollama();

	await chat({ id: "o", runtime: "ollama", url: server.url, defaultModel: MODEL, ollama: { numCtx: 65_536 } });

	strictEqual(server.chats[0]?.options?.num_ctx, 65_536);
});

it("sends no num_ctx when none is configured, so a shared server is not made to reload", async () => {
	const server = await ollama();

	await chat({ id: "o", runtime: "ollama", url: server.url, defaultModel: MODEL });

	strictEqual(server.chats.length, 1);
	strictEqual("num_ctx" in (server.chats[0]?.options ?? {}), false);
});

function plan(connection: ConnectionDescriptor, maximum: number | null, loaded: number | null) {
	return resolveContextWindowDetails(connection, ollamaRuntime, MODEL, null, maximum, loaded);
}

it("plans against numCtx over the loaded window the next request will replace", () => {
	const connection: ConnectionDescriptor = { id: "o", runtime: "ollama", ollama: { numCtx: 65_536 } };

	const details = plan(connection, 262_144, 32_768);

	strictEqual(details.effectiveContextWindow, 65_536);
	strictEqual(details.contextWindowSource, "connection-override");
});

it("caps numCtx at the model maximum and at a smaller explicit window", () => {
	const connection: ConnectionDescriptor = { id: "o", runtime: "ollama", ollama: { numCtx: 524_288 } };
	const capped = plan(connection, 262_144, null);
	strictEqual(capped.effectiveContextWindow, 262_144);
	strictEqual(capped.contextWindowSource, "probe");

	const overridden = plan({ ...connection, capabilities: { contextWindow: 40_960 } }, 262_144, null);
	strictEqual(overridden.effectiveContextWindow, 40_960);
});

it("keeps the loaded window in charge when numCtx is unset", () => {
	const details = plan({ id: "o", runtime: "ollama" }, 262_144, 32_768);

	strictEqual(details.effectiveContextWindow, 32_768);
	strictEqual(details.contextWindowSource, "loaded");
});

it("validates connections[].ollama.numCtx as a positive integer", () => {
	const connection = (ollama: unknown) => ({
		connections: [{ id: "o", runtime: "ollama", url: "http://127.0.0.1:11434", ollama }],
	});

	const valid = validateSettings(connection({ numCtx: 65_536 }));
	deepStrictEqual(valid.issues, []);
	deepStrictEqual(valid.settings.connections[0]?.ollama, { numCtx: 65_536 });

	for (const bad of [{ numCtx: 0 }, { numCtx: 1.5 }, { numCtx: "65536" }, { numCtx: 1, keepAlive: 1 }]) {
		const result = validateSettings(connection(bad));
		strictEqual(result.issues.length > 0, true, JSON.stringify(bad));
	}
});

it("plans a cold model at the 131072 cap, not a larger model maximum", () => {
	const details = plan({ id: "o", runtime: "ollama" }, 262_144, null);

	strictEqual(details.effectiveContextWindow, 131_072);
	strictEqual(details.contextWindowSource, "probe");
});

it("plans a cold model whose maximum is below the cap at that maximum", () => {
	strictEqual(plan({ id: "o", runtime: "ollama" }, 32_768, null).effectiveContextWindow, 32_768);
});

it("plans a loaded model at its loaded window, not the cold cap", () => {
	const details = plan({ id: "o", runtime: "ollama" }, 262_144, 32_768);

	strictEqual(details.effectiveContextWindow, 32_768);
	strictEqual(details.contextWindowSource, "loaded");
});

it("plans a cold model at a configured numCtx", () => {
	const connection: ConnectionDescriptor = { id: "o", runtime: "ollama", ollama: { numCtx: 65_536 } };

	strictEqual(plan(connection, 262_144, null).effectiveContextWindow, 65_536);
});

it("drops thinking blocks from foreign models while keeping same-model thinking and non-thinking content", async () => {
	const server = await ollama();
	const connection: ConnectionDescriptor = { id: "o", runtime: "ollama", url: server.url, defaultModel: MODEL };
	const model = ollamaRuntime.synthesizeModel?.(connection, MODEL, null) as Model<"ollama-native">;
	const usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const result = await ollamaNativeApiProvider
		.stream(model, {
			messages: [
				{ role: "user", content: "first question", timestamp: 0 },
				{
					role: "assistant",
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					content: [
						{ type: "thinking", thinking: "foreign model reasoning" },
						{ type: "text", text: "foreign answer" },
						{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } },
					],
					usage,
					stopReason: "toolUse",
					timestamp: 1,
				},
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "read",
					content: [{ type: "text", text: "readme text" }],
					isError: false,
					timestamp: 2,
				},
				{
					role: "assistant",
					api: model.api,
					provider: model.provider,
					model: model.id,
					content: [
						{ type: "thinking", thinking: "same model reasoning" },
						{ type: "text", text: "same model answer" },
					],
					usage,
					stopReason: "stop",
					timestamp: 3,
				},
				{ role: "user", content: "follow-up", timestamp: 4 },
			],
		})
		.result();
	strictEqual(result.stopReason, "stop");
	const sent = server.chats[0]?.messages ?? [];
	const foreignAssistant = sent[1];
	const sameAssistant = sent[3];
	strictEqual(foreignAssistant?.content, "foreign answer");
	strictEqual("thinking" in (foreignAssistant ?? {}), false);
	deepStrictEqual(foreignAssistant?.tool_calls, [{ function: { name: "read", arguments: { path: "README.md" } } }]);
	strictEqual(sameAssistant?.content, "same model answer");
	strictEqual(sameAssistant?.thinking, "same model reasoning");
});
