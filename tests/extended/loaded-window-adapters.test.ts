// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { it } from "node:test";
import lemonadeRuntime from "../../src/domains/providers/runtimes/local-native/lemonade-openai.js";
import lmstudioRuntime from "../../src/domains/providers/runtimes/local-native/lmstudio.js";
import openaiCompatRuntime from "../../src/domains/providers/runtimes/protocol/openai-compat.js";
import type { ProbeContext } from "../../src/domains/providers/types/runtime-descriptor.js";

const context: ProbeContext = { credentialsPresent: new Set(), httpTimeoutMs: 2_000 };

async function serverFor(responses: Record<string, unknown>): Promise<{ url: string; close: () => Promise<void> }> {
	const server = createServer((request, response) => {
		const body = responses[request.url ?? ""];
		response.writeHead(body === undefined ? 404 : 200, { "content-type": "application/json" });
		response.end(JSON.stringify(body ?? { error: "not found" }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

it("uses LM Studio's loaded 880,128 context per request at parallel four", async () => {
	const server = await serverFor({
		"/lmstudio-greeting": { lmstudio: true },
		"/api/v1/models": {
			models: [
				{
					key: "nemotron",
					type: "llm",
					max_context_length: 1_048_576,
					loaded_instances: [{ id: "nemotron", config: { context_length: 880_128, parallel: 4 } }],
				},
				{ key: "cold", type: "llm", max_context_length: 1_048_576, loaded_instances: [] },
			],
		},
	});
	try {
		const probed = await lmstudioRuntime.probe?.(
			{ id: "studio", runtime: "lmstudio", url: server.url, defaultModel: "nemotron" },
			context,
		);
		strictEqual(probed?.ok, true);
		strictEqual(probed?.modelCapabilities?.nemotron?.contextWindow, 880_128);
		strictEqual(probed?.modelStates?.nemotron?.contextLength, 880_128);
		strictEqual(probed?.modelStates?.nemotron?.modelMaxContextLength, 1_048_576);
		strictEqual(probed?.discoveredCapabilities?.parallelSlots, 4);
		strictEqual(probed?.modelCapabilities?.cold?.contextWindow, undefined);
		strictEqual(probed?.modelStates?.cold?.modelMaxContextLength, 1_048_576);
	} finally {
		await server.close();
	}
});

it("uses Lemonade's loaded instance ahead of a larger catalog maximum", async () => {
	const server = await serverFor({
		"/v1/models": {
			data: [
				{
					id: "lemon",
					owned_by: "lemonade",
					labels: ["chat"],
					max_context_length: 262_144,
					loaded_instance: { config: { context_length: 32_768 } },
				},
			],
		},
	});
	try {
		const probed = await lemonadeRuntime.probe?.(
			{ id: "lemonade", runtime: "lemonade", url: server.url, defaultModel: "lemon" },
			context,
		);
		strictEqual(probed?.ok, true);
		strictEqual(probed?.modelCapabilities?.lemon?.contextWindow, 32_768);
		strictEqual(probed?.modelStates?.lemon?.contextLength, 32_768);
		strictEqual(probed?.modelStates?.lemon?.modelMaxContextLength, 262_144);
	} finally {
		await server.close();
	}
});

it("reads the window an OpenAI-compatible listing serves from vLLM's max_model_len and a bare context_length", async () => {
	const server = await serverFor({
		"/v1/models": {
			data: [
				{ id: "vllm-model", object: "model", owned_by: "vllm", max_model_len: 32_768 },
				{ id: "gateway-model", object: "model", context_length: 8_192 },
				{ id: "lemon", object: "model", context_length: 131_072, max_context_window: 1_048_576 },
			],
		},
	});
	try {
		const probed = await openaiCompatRuntime.probe?.(
			{ id: "compat", runtime: "openai-compat", url: `${server.url}/v1`, defaultModel: "gateway-model" },
			context,
		);
		strictEqual(probed?.ok, true);
		strictEqual(probed?.modelCapabilities?.["vllm-model"]?.contextWindow, 32_768);
		strictEqual(probed?.modelCapabilities?.["gateway-model"]?.contextWindow, 8_192);
		strictEqual(probed?.discoveredCapabilities?.contextWindow, 8_192);
		strictEqual(probed?.modelStates?.["gateway-model"], undefined, "a served window is not the model maximum");
		strictEqual(probed?.modelCapabilities?.lemon?.contextWindow, 131_072);
		strictEqual(probed?.modelStates?.lemon?.modelMaxContextLength, 1_048_576);
	} finally {
		await server.close();
	}
});

it("asks an OpenAI-compatible server for its model list once, as both the health check and the listing", async () => {
	const seen: string[] = [];
	const listing = { status: 200, body: JSON.stringify({ data: [{ id: "m1" }, { id: "m2" }] }) };
	let models: Array<{ status: number; body: string }> = [];
	const server = createServer((request, response) => {
		seen.push(request.url ?? "");
		const answer =
			request.url === "/v1/models"
				? (models.shift() ?? listing)
				: request.url === "/api/v0/models"
					? {
							status: 200,
							body: JSON.stringify({
								data: [{ id: "m1", state: "loaded", loaded_context_length: 8192, max_context_length: 32768 }],
							}),
						}
					: { status: 404, body: JSON.stringify({ error: "not found" }) };
		response.writeHead(answer.status, { "content-type": "application/json" });
		response.end(answer.body);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
	const connection = { id: "compat", runtime: "openai-compat", url, defaultModel: "m1" };
	const probe = async () => ({ ...(await openaiCompatRuntime.probe?.(connection, context)), latencyMs: 0 });
	try {
		const healthy = await probe();
		deepStrictEqual(seen.splice(0), ["/v1/models", "/api/v0/models"]);
		deepStrictEqual(healthy.models, ["m1", "m2"]);
		strictEqual(healthy.modelStates?.m1?.contextLength, 8192);
		strictEqual(healthy.modelStates?.m1?.modelMaxContextLength, 32_768);
		// A healthy head whose body is no listing is asked for the catalog again, so the vendor details still land.
		models = [{ status: 200, body: "<html>proxy</html>" }];
		deepStrictEqual(await probe(), healthy);
		deepStrictEqual(seen.splice(0), ["/v1/models", "/v1/models", "/api/v0/models"]);
		models = [{ status: 503, body: "{}" }];
		deepStrictEqual(await probe(), { ok: false, latencyMs: 0, status: 503, error: "HTTP 503: Service Unavailable" });
		deepStrictEqual(seen.splice(0), ["/v1/models"]);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

it("does not refetch /v1/models after a healthy head whose body times out or aborts", async () => {
	const seen: string[] = [];
	const server = createServer((request, response) => {
		seen.push(request.url ?? "");
		response.writeHead(200, { "content-type": "application/json" });
		response.write('{"data":[');
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
	const connection = { id: "compat", runtime: "openai-compat", url, defaultModel: "m1" };
	try {
		const timedOut = await openaiCompatRuntime.probe?.(connection, {
			credentialsPresent: new Set(),
			httpTimeoutMs: 120,
		});
		strictEqual(timedOut?.ok, true);
		strictEqual(timedOut?.models, undefined);
		deepStrictEqual(seen.splice(0), ["/v1/models"]);

		const caller = new AbortController();
		setTimeout(() => caller.abort(), 50);
		const aborted = await openaiCompatRuntime.probe?.(connection, {
			credentialsPresent: new Set(),
			httpTimeoutMs: 2_000,
			signal: caller.signal,
		});
		strictEqual(aborted?.ok, true);
		strictEqual(aborted?.models, undefined);
		deepStrictEqual(seen.splice(0), ["/v1/models"]);
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});
