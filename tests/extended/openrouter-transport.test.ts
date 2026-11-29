// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";

import { parseCatalogRow } from "../../src/core/catalog-row.js";
import { getCatalogModelForRuntime, resolveEffectivePricing } from "../../src/domains/providers/catalog.js";
import {
	connectionCatalogRow,
	pinConnectionCatalogRow,
	setConnectionCatalogRows,
} from "../../src/domains/providers/connection-catalog-rows.js";
import {
	readConnectionModelSnapshot,
	recordProbedModelSnapshot,
} from "../../src/domains/providers/connection-model-cache.js";
import openrouter from "../../src/domains/providers/runtimes/cloud/openrouter.js";
import type { ConnectionDescriptor } from "../../src/domains/providers/types/connection-descriptor.js";
import { streamSimple } from "../../src/engine/ai.js";
import { registerPancodeApiProviders } from "../../src/engine/apis/index.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

registerPancodeApiProviders();

function response(anthropic: boolean): Response {
	const events = anthropic
		? [
				{
					type: "message_start",
					message: {
						id: "fixture",
						type: "message",
						role: "assistant",
						model: "fixture",
						content: [],
						usage: { input_tokens: 1, output_tokens: 0 },
					},
				},
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "wire-ok" } },
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
				{ type: "message_stop" },
			]
		: [
				{ choices: [{ index: 0, delta: { content: "wire-ok" } }] },
				{
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				},
			];
	const body = events
		.map((event) => `${"type" in event ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`)
		.join("");
	return new Response(body + (anthropic ? "" : "data: [DONE]\n\n"), {
		headers: { "content-type": "text/event-stream" },
	});
}

const cases = [
	{
		name: "catalog Anthropic transport",
		id: "anthropic/claude-fable-5.1",
		api: "anthropic-messages",
		base: "https://openrouter.ai/api",
		path: "/v1/messages",
	},
	{
		name: "catalog OpenAI transport",
		id: "openai/gpt-4o",
		api: "openai-completions",
		base: "https://openrouter.ai/api/v1",
		path: "/chat/completions",
	},
	{
		name: "unknown model default",
		id: "fixture/unknown-model",
		api: "openai-completions",
		base: "https://openrouter.ai/api/v1",
		path: "/chat/completions",
	},
	{
		name: "explicit standard URL for a Claude model",
		id: "anthropic/claude-fable-5.1",
		url: "https://openrouter.ai/api/v1",
		api: "openai-completions",
		base: "https://openrouter.ai/api/v1",
		path: "/chat/completions",
	},
	{
		name: "custom endpoint for a Claude model",
		id: "anthropic/claude-fable-5.1",
		url: "https://gateway.invalid/router/v1/",
		api: "openai-completions",
		base: "https://gateway.invalid/router/v1/",
		path: "chat/completions",
	},
	{
		name: "custom endpoint for an OpenAI model",
		id: "openai/gpt-4o",
		url: "https://gateway.invalid/v1",
		api: "openai-completions",
		base: "https://gateway.invalid/v1",
		path: "/chat/completions",
	},
	{
		name: "custom endpoint for an unknown model",
		id: "fixture/unknown-model",
		url: "https://gateway.invalid/v1",
		api: "openai-completions",
		base: "https://gateway.invalid/v1",
		path: "/chat/completions",
	},
] as const;

describe("OpenRouter catalog transport", () => {
	for (const fixture of cases) {
		it(`constructs and dispatches the ${fixture.name} request`, async () => {
			const connection: ConnectionDescriptor = {
				id: "router",
				runtime: "openrouter",
				...("url" in fixture ? { url: fixture.url } : {}),
				auth: { headers: { "X-Contract": "transport", "X-OpenRouter-Title": "Contract title" } },
				capabilities: { contextWindow: 123456 },
				pricing: { input: 2, output: 3 },
			};
			const model = openrouter.synthesizeModel(connection, fixture.id, null);
			const catalog = getCatalogModelForRuntime("openrouter", fixture.id);
			strictEqual(model.api, fixture.api);
			strictEqual(model.baseUrl, fixture.base);
			strictEqual(model.contextWindow, 123456);
			strictEqual(model.cost.input, 2);
			strictEqual(model.cost.output, 3);
			if (catalog && catalog.api === model.api) {
				deepStrictEqual(model.compat, catalog.compat);
				deepStrictEqual(model.thinkingLevelMap, catalog.thinkingLevelMap);
			} else {
				strictEqual(model.compat, undefined, "another API's compatibility flags must not leak");
				strictEqual(model.thinkingLevelMap, undefined, "another API's native effort map must not leak");
			}
			let calls = 0;
			let payload: Record<string, unknown> | undefined;
			const result = await streamSimple(
				model,
				{
					systemPrompt: "System fixture",
					messages: [{ role: "user", content: "Hello", timestamp: 0 }],
				},
				{
					apiKey: "fixture-key",
					maxTokens: 128,
					...(model.reasoning ? { reasoning: "high" as const } : {}),
					fetch: async (input, init) => {
						calls += 1;
						const request = new Request(input, init);
						strictEqual(request.url.split("?")[0], fixture.base + fixture.path);
						strictEqual(request.headers.get("x-contract"), "transport");
						strictEqual(request.headers.get("x-openrouter-title"), "Contract title");
						strictEqual(request.headers.get("http-referer"), "https://github.com/PanStudio/pancode");
						payload = (await request.json()) as Record<string, unknown>;
						return response(fixture.api === "anthropic-messages");
					},
				},
			).result();
			strictEqual(calls, 1, result.errorMessage);
			strictEqual(result.stopReason, "stop", result.errorMessage);
			deepStrictEqual(result.content, [{ type: "text", text: "wire-ok" }]);
			ok(payload);
			strictEqual(payload.model, fixture.id);
			ok(Array.isArray(payload.messages));
			if (fixture.api === "anthropic-messages") {
				ok(Array.isArray(payload.system));
				deepStrictEqual(payload.thinking, {
					type: "adaptive",
					display: "summarized",
					block_binding: { prefix_mismatch_behavior: "drop_block" },
				});
				strictEqual(result.providerThinkingLevel, "high");
			} else {
				strictEqual(payload.system, undefined);
				strictEqual(payload.thinking, undefined);
				// Hosted catalog models carry no runtime metadata, so PanCode's chat-template overlay never reaches them.
				strictEqual(payload.chat_template_kwargs, undefined);
				strictEqual(result.api, "openai-completions");
			}
		});
	}
});

describe("OpenRouter per-key catalog", () => {
	it("lists the key's chat models at the key's limits and prices, and prices main and worker from that one row", async () => {
		const env = await isolatePancodeEnv("pancode-openrouter-key-catalog-");
		const realFetch = globalThis.fetch;
		const connection: ConnectionDescriptor = {
			id: "router-key",
			runtime: "openrouter",
			url: "https://router.fixture/api/v1",
		};
		const ctx = { credentialsPresent: new Set<string>(), httpTimeoutMs: 5_000, authToken: "or-key" };
		let userList: "ok" | 404 | 500 = "ok";
		const userRequests: Request[] = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const request = new Request(input, init);
			const path = new URL(request.url).pathname;
			if (path.endsWith("/key")) return Response.json({ data: { label: "fixture" } });
			if (path.endsWith("/models/user")) {
				userRequests.push(request);
				if (userList !== "ok") return new Response("{}", { status: userList });
				return Response.json({
					data: [
						{
							id: "openai/gpt-4o",
							context_length: 64_000,
							top_provider: { context_length: 32_000, max_completion_tokens: 2_048 },
							pricing: { prompt: "0.000004", completion: "0.000016" },
						},
						{ id: "fixture/unbundled", context_length: 50_000, pricing: { prompt: "0.000001", completion: "0.000002" } },
					],
				});
			}
			if (path.endsWith("/models"))
				return Response.json({
					data: [{ id: "openai/gpt-4o" }, { id: "anthropic/claude-fable-5.1" }, { id: "fixture/unbundled" }],
				});
			throw new Error(`unexpected fixture request ${request.url}`);
		}) as typeof fetch;
		try {
			const probe = await openrouter.probe?.(connection, ctx);
			ok(probe?.ok, probe?.error);
			deepStrictEqual(probe.models, ["openai/gpt-4o", "fixture/unbundled"], "the key cannot use the Claude model");
			deepStrictEqual(probe.modelCapabilities?.["openai/gpt-4o"], { contextWindow: 32_000, maxTokens: 2_048 });
			strictEqual(probe.notes, undefined);
			strictEqual(userRequests[0]?.headers.get("authorization"), "Bearer or-key");
			ok(userRequests[0]?.signal instanceof AbortSignal);
			recordProbedModelSnapshot(connection, openrouter, probe);

			const main = resolveEffectivePricing(connection, openrouter, "openai/gpt-4o");
			const publicRates = getCatalogModelForRuntime("openrouter", "openai/gpt-4o")?.cost;
			strictEqual(main.pricedBy, "catalog");
			ok(Math.abs((main.rates?.input ?? 0) - 4) < 1e-9 && Math.abs((main.rates?.output ?? 0) - 16) < 1e-9);
			ok(publicRates && publicRates.input !== main.rates?.input, "the key's row outranks the public catalog row");
			const model = openrouter.synthesizeModel(connection, "openai/gpt-4o", null);
			deepStrictEqual([model.cost, model.contextWindow, model.maxTokens], [main.rates, 32_000, 2_048]);
			const unbundled = openrouter.synthesizeModel(connection, "fixture/unbundled", null);
			strictEqual(unbundled.contextWindow, 50_000);
			deepStrictEqual(unbundled.cost, resolveEffectivePricing(connection, openrouter, "fixture/unbundled").rates);
			strictEqual(
				resolveEffectivePricing({ ...connection, pricing: { input: 1, output: 1 } }, openrouter, "openai/gpt-4o").pricedBy,
				"connection-rates",
				"declared rates still rank first",
			);

			// A worker prices from the row its spec carries, never its own cache.
			const row = parseCatalogRow(JSON.parse(JSON.stringify(connectionCatalogRow(connection, "openai/gpt-4o"))));
			ok(row);
			const worker = { ...connection, id: "router-key-worker" };
			pinConnectionCatalogRow(worker, "openai/gpt-4o", row);
			setConnectionCatalogRows(worker, undefined);
			deepStrictEqual(resolveEffectivePricing(worker, openrouter, "openai/gpt-4o"), main);
			deepStrictEqual(openrouter.synthesizeModel(worker, "openai/gpt-4o", null).cost, model.cost);

			// A new process loads the rows with the snapshot; an edited URL stops using them at once.
			setConnectionCatalogRows(connection, undefined);
			strictEqual(resolveEffectivePricing(connection, openrouter, "openai/gpt-4o").rates?.input, publicRates.input);
			readConnectionModelSnapshot(connection);
			deepStrictEqual(resolveEffectivePricing(connection, openrouter, "openai/gpt-4o"), main);
			const moved = { ...connection, url: "https://elsewhere.fixture/api/v1" };
			strictEqual(resolveEffectivePricing(moved, openrouter, "openai/gpt-4o").rates?.input, publicRates.input);
			strictEqual(resolveEffectivePricing(moved, openrouter, "fixture/unbundled").pricedBy, "none");

			// A proxy without the endpoint keeps the public list silently, and the re-probe drops the key's rows.
			userList = 404;
			const proxied = await openrouter.probe?.(connection, ctx);
			ok(proxied?.ok);
			deepStrictEqual([proxied.models?.length, proxied.modelRates, proxied.notes], [3, undefined, undefined]);
			recordProbedModelSnapshot(connection, openrouter, proxied);
			strictEqual(resolveEffectivePricing(connection, openrouter, "openai/gpt-4o").rates?.input, publicRates.input);

			// Any other failure keeps the public list with one plain note.
			userList = 500;
			const failed = await openrouter.probe?.(connection, ctx);
			ok(failed?.ok);
			strictEqual(failed.models?.length, 3);
			strictEqual(failed.notes?.length, 1);
			match(failed.notes?.[0] ?? "", /did not list this key's models \(OpenRouter model list request failed: 500\)/u);
		} finally {
			globalThis.fetch = realFetch;
			env.restore();
		}
	});
});
