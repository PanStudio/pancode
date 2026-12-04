// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** In-prefix compaction admission (A8): which routes may summarize inside the cached request prefix, and at what cost. */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import type { Message, Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import openaiCodex from "../../src/domains/providers/runtimes/cloud/openai-codex.js";
import { engineMainStreamSimple } from "../../src/engine/api-registry.js";
import { normalizeContext } from "../../src/engine/context.js";
import { type MainRequestRecord, prepareInPrefixSummary } from "../../src/engine/in-prefix-summary.js";
import type { EngineAgent as Agent, EngineModel } from "../../src/engine/types.js";

function model(api: string, overrides: Partial<EngineModel> = {}): EngineModel {
	return {
		id: "fixture",
		name: "fixture",
		api,
		provider: "fixture",
		baseUrl: "https://fixture.invalid",
		reasoning: false,
		input: ["text"],
		contextWindow: 200_000,
		maxTokens: 8_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		...overrides,
	} as EngineModel;
}

const history: Message[] = [{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 }];

function agent(m: EngineModel): Agent {
	return {
		state: { model: m, messages: history },
		convertToLlm: async (messages: Message[]) => messages,
	} as unknown as Agent;
}

function record(m: EngineModel, cachedTokens: number | null): MainRequestRecord {
	return {
		request: { model: m, context: { messages: history }, options: {} },
		sentAt: 1_000,
		promptTokens: 20_000,
		cachedTokens,
	};
}

const free = { free: true };
const unknown = { free: false };

test("a slot cache is trusted only on a route known to bill nothing whose last request reused a prefix", async () => {
	const slot = model("openai-completions", { provider: "llamacpp" });
	const admitted = await prepareInPrefixSummary(agent(slot), record(slot, 18_432), free, undefined, 2_000);
	ok(typeof admitted === "object");
	// Prefill bills nothing for cached tokens, but up to one checkpoint of them is prefilled again.
	const tailCost = admitted.inputCost("") - 4096;
	ok(tailCost > 0 && tailCost < 100);
	strictEqual(await prepareInPrefixSummary(agent(slot), record(slot, 0), free, undefined, 2_000), "no-cache-reuse");
});

test("an unpriced completions gateway reporting cache reads stays unknown and is refused", async () => {
	// LiteLLM-style gateway with no declared rates: zero catalog cost, but its backend and cache are unknown.
	const gateway = model("openai-completions", { provider: "litellm" });
	strictEqual(
		await prepareInPrefixSummary(agent(gateway), record(gateway, 18_432), unknown, undefined, 2_000),
		"lifetime-unknown",
	);
	const pricedGateway = model("openai-completions", { cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } });
	strictEqual(
		await prepareInPrefixSummary(agent(pricedGateway), record(pricedGateway, 18_432), unknown, undefined, 2_000),
		"lifetime-unknown",
	);
});

test("OpenAI Responses prices the cached prefix from the catalog and expires with the hosted lifetime", async () => {
	const responses = model("openai-responses", { cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 0 } });
	const admitted = await prepareInPrefixSummary(agent(responses), record(responses, 0), unknown, undefined, 2_000);
	ok(typeof admitted === "object");
	const tailCost = admitted.inputCost("") - 0.1 * 20_000;
	ok(tailCost > 0 && tailCost < 100);
	strictEqual(
		await prepareInPrefixSummary(agent(responses), record(responses, 0), unknown, undefined, 1_000 + 300_000),
		"expired",
	);
	const google = model("google-generative-ai");
	strictEqual(
		await prepareInPrefixSummary(agent(google), record(google, 0), unknown, undefined, 2_000),
		"unsupported-api",
	);
});

test("openai-codex-responses qualifies for in-prefix compaction with disableContinuation and preserves wire prefix", async () => {
	const codex = openaiCodex.synthesizeModel(
		{ id: "fixture", runtime: "openai-codex", url: "https://codex.invalid/backend-api" },
		"gpt-6-luna",
		null,
	);
	const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_fixture" } }));
	const fakeJwt = `e30.${claims.toString("base64url")}.sig`;
	const tools: Tool[] = [{ name: "read", description: "Read a file", parameters: Type.Object({ path: Type.String() }) }];
	const mainContext = normalizeContext({ systemPrompt: "System instructions.", tools, messages: history });
	const mainOptions = { sessionId: "pancode-m-head-0", apiKey: fakeJwt, transport: "sse" as const };
	const captured: Array<{ body: Record<string, unknown>; sessionHeader: string | null }> = [];
	const captureFetch: typeof globalThis.fetch = async (_input, init) => {
		const raw = init?.body;
		const text =
			typeof raw === "string" ? raw : raw instanceof Uint8Array ? zstdDecompressSync(raw).toString("utf8") : "{}";
		const headers = new Headers(init?.headers);
		captured.push({
			body: JSON.parse(text) as Record<string, unknown>,
			sessionHeader: headers.get("session_id") ?? headers.get("session-id"),
		});
		const response = { id: "resp_1", status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 1 } };
		return new Response(`data: ${JSON.stringify({ type: "response.completed", response })}\n\n`, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	};
	await engineMainStreamSimple(codex, mainContext, { ...mainOptions, fetch: captureFetch }).result();
	const last: MainRequestRecord = {
		request: { model: codex, context: mainContext, options: mainOptions },
		sentAt: 1_000,
		promptTokens: 20_000,
		cachedTokens: 16_000,
	};
	const codexAgent = {
		state: { model: codex, messages: mainContext.messages },
		convertToLlm: async (messages: Message[]) => messages,
		getApiKey: async () => fakeJwt,
	} as unknown as Agent;
	const admitted = await prepareInPrefixSummary(codexAgent, last, unknown, undefined, 2_000);
	ok(typeof admitted === "object");
	strictEqual(await prepareInPrefixSummary(codexAgent, last, unknown, undefined, 1_000 + 300_000), "expired");
	const stream = admitted.stream("Summarize this conversation.", { maxTokens: 512, fetch: captureFetch });
	await stream.result();
	const [mainReq, summaryReq] = captured;
	ok(mainReq && summaryReq, "captured both main and in-prefix summary requests");
	const mainInput = mainReq.body.input as unknown[];
	const summaryInput = summaryReq.body.input as Array<Record<string, unknown>>;
	ok(Array.isArray(mainInput) && Array.isArray(summaryInput));
	deepStrictEqual(
		summaryInput.slice(0, mainInput.length),
		mainInput,
		"in-prefix summary leading items must equal the main request's normalized tools/system/history prefix",
	);
	strictEqual(summaryInput.length, mainInput.length + 1);
	deepStrictEqual(summaryInput.at(-1), {
		role: "user",
		content: [{ type: "input_text", text: "Summarize this conversation." }],
	});
	strictEqual(summaryReq.body.prompt_cache_key, mainReq.body.prompt_cache_key);
	strictEqual(summaryReq.sessionHeader, mainReq.sessionHeader);
	strictEqual(summaryReq.body.max_output_tokens, 512);
	strictEqual(summaryReq.body.previous_response_id, undefined);
});
