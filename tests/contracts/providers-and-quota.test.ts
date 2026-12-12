// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AssistantMessageEvent, Context, Model } from "@earendil-works/pi-ai";
import { rememberOAuthCallFailure, withOAuthRefresh } from "../../src/core/oauth-retry.js";
import { FileAuthStorageBackend } from "../../src/domains/providers/auth/backend-file.js";
import { AuthStorage, resolveAuthConnection } from "../../src/domains/providers/auth/storage.js";
import type { ProvidersContract } from "../../src/domains/providers/index.js";
import litellmRuntime from "../../src/domains/providers/runtimes/protocol/litellm.js";
import { synthesizeOpenAICompatModel } from "../../src/domains/providers/runtimes/protocol/openai-compat.js";
import { resolveSideCallAuth } from "../../src/domains/providers/side-call-auth.js";
import { EMPTY_CAPABILITIES } from "../../src/domains/providers/types/capability-flags.js";
import type { ConnectionDescriptor } from "../../src/domains/providers/types/connection-descriptor.js";
import type { RuntimeDescriptor } from "../../src/domains/providers/types/runtime-descriptor.js";
import { callSettlementFromMessage } from "../../src/domains/telemetry/call-facts.js";
import { openAICompletionsApiProvider } from "../../src/engine/apis/openai-completions.js";
import { registerPancodeOAuthProviders } from "../../src/engine/oauth.js";
import { jsonResponse } from "../harness/quota-fetch.js";

describe("auth oauth refresh", () => {
	registerPancodeOAuthProviders();
	const realFetch = globalThis.fetch;
	const globusResponse = (access: string, refresh = "refresh-new", expiresIn = 3600) =>
		jsonResponse({
			access_token: "root-token-not-gateway",
			resource_server: "auth.globus.org",
			other_tokens: [
				{
					resource_server: "681c10cc-f684-4540-bcd7-0b4df3bc26ef",
					access_token: access,
					refresh_token: refresh,
					expires_in: expiresIn,
				},
			],
		});

	let root: string;
	let path: string;
	let calls: Array<{ url: string; body: string }>;
	const open = () => new AuthStorage(new FileAuthStorageBackend(path));
	const mockFetch = (fn: (url: string, init?: RequestInit) => Promise<Response>) => {
		globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
			calls.push({ url: String(url), body: String(init?.body) });
			return fn(String(url), init);
		}) as typeof fetch;
	};
	const seed = (expiresInMs: number, provider = "alcf", access = "old-access", withMistral = provider === "alcf") => {
		const lines = [
			"version: 2",
			"entries:",
			`  ${provider}:`,
			"    type: oauth",
			`    access: ${access}`,
			"    refresh: refresh-old",
			`    expires: ${Date.now() + expiresInMs}`,
			"    updatedAt: 2026-01-01T00:00:00.000Z",
			...(withMistral ? ["  mistral:", "    type: api_key", '    key: "sk-keep"'] : []),
			"",
		];
		writeFileSync(path, lines.join("\n"), "utf8");
	};

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pancode-oauth-refresh-"));
		path = join(root, "credentials.yaml");
		calls = [];
	});
	afterEach(() => {
		globalThis.fetch = realFetch;
		rmSync(root, { recursive: true, force: true });
	});

	it("handles expired, fresh, skew-window, server-rejected (#427), and Anthropic OAuth refreshes", async () => {
		seed(-1000);
		mockFetch(async () => globusResponse("access-new"));
		const storage = open();
		strictEqual((await storage.resolveApiKey("alcf")).apiKey, "access-new");
		strictEqual(calls.length, 1);
		ok(calls[0]?.body.includes("grant_type=refresh_token"));
		const text = readFileSync(path, "utf8");
		ok(text.includes("access-new") && text.includes("refresh-new") && text.includes("sk-keep"), text);
		strictEqual(storage.damageReason(), null);
		const reopened = open().get("alcf");
		strictEqual(reopened?.type, "oauth");
		ok(typeof reopened?.updatedAt === "string" && reopened.updatedAt !== "2026-01-01T00:00:00.000Z");

		seed(60 * 60_000);
		globalThis.fetch = (async () => {
			throw new Error("network must not be touched");
		}) as typeof fetch;
		strictEqual((await open().resolveApiKey("alcf")).apiKey, "old-access");

		calls = [];
		mockFetch(async () => globusResponse(`access-${calls.length}`));
		seed(2 * 60_000);
		strictEqual((await open().resolveApiKey("alcf")).apiKey, "access-1");
		strictEqual(calls.length, 1);

		seed(60 * 60_000, "openai-codex", "codex-old");
		const codexAccess = `h.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-427" } })).toString("base64")}.s`;
		mockFetch(async () => jsonResponse({ access_token: codexAccess, refresh_token: "refresh-new", expires_in: 3600 }));
		const codexStore = open();
		const auth = {
			resolveForConnection: (c, r, o) =>
				codexStore.resolveForConnection(resolveAuthConnection(c, r), { includeFallback: false, ...o }),
		} as Pick<ProvidersContract["auth"], "resolveForConnection"> as ProvidersContract["auth"];
		const sideAuth = await resolveSideCallAuth(
			auth,
			{ id: "codex", runtime: "openai-codex" } as ConnectionDescriptor,
			{ id: "openai-codex", auth: "oauth" } as RuntimeDescriptor,
			"unused",
		);
		strictEqual(sideAuth.apiKey, "codex-old");
		strictEqual(calls.length, 1);
		const sent: string[] = [];
		strictEqual(
			await withOAuthRefresh(sideAuth, async ({ apiKey }) => {
				sent.push(String(apiKey));
				if (apiKey !== "codex-old") return "ok";
				const error = new Error("provider request failed");
				rememberOAuthCallFailure(error, { invoked: true, stage: "provider", httpStatus: 401, errorClass: "http" });
				throw error;
			}),
			"ok",
		);
		deepStrictEqual(sent, ["codex-old", codexAccess]);
		strictEqual(calls.length, 2);
		ok(calls[1]?.url.includes("auth.openai.com/oauth/token"), calls[1]?.url);
		ok(readFileSync(path, "utf8").includes(codexAccess));

		calls = [];
		seed(-1000, "anthropic-max", "sk-ant-oat01-old");
		mockFetch(async () =>
			jsonResponse({ access_token: "sk-ant-oat01-new", refresh_token: "refresh-new", expires_in: 3600 }),
		);
		strictEqual((await open().resolveApiKey("anthropic-max")).apiKey, "sk-ant-oat01-new");
		strictEqual(calls.length, 1);
		ok(calls[0]?.url.includes("oauth/token"), calls[0]?.url);
	});

	it("preserves credentials on rejection, network error, and write failure, and propagates abort", async () => {
		seed(-1000);
		const before = readFileSync(path, "utf8");
		mockFetch(async () => new Response("invalid_grant", { status: 400 }));
		const rejectedStore = open();
		const rejected = await rejectedStore.resolveApiKey("alcf");
		deepStrictEqual(
			[rejected.apiKey, rejected.available, rejected.source, rejectedStore.status("alcf").available],
			[undefined, false, "stored-oauth", false],
		);
		strictEqual(readFileSync(path, "utf8"), before);

		mockFetch(async () => {
			throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) });
		});
		const net = await open().resolveApiKey("alcf");
		strictEqual(net.available, false);
		ok(/network error/.test(net.detail ?? "") && !/again\./.test(net.detail ?? ""), String(net.detail));
		strictEqual(readFileSync(path, "utf8"), before);

		mockFetch(async () => globusResponse("access-unwritable"));
		const backend = new FileAuthStorageBackend(path);
		const unwritable = new AuthStorage({
			read: () => backend.read(),
			withLock: (fn) => backend.withLock(fn),
			withLockAsync: (fn, options) =>
				backend.withLockAsync(async (cur) => {
					const out = await fn(cur);
					if (out.next !== undefined) throw new Error("ENOSPC: no space left on device");
					return out;
				}, options),
		});
		strictEqual((await unwritable.resolveApiKey("alcf")).apiKey, undefined);
		strictEqual(readFileSync(path, "utf8"), before);
		const kept = unwritable.get("alcf");
		ok(kept?.type === "oauth" && kept.access === "old-access");

		const controller = new AbortController();
		globalThis.fetch = ((_u: unknown, init?: RequestInit) =>
			new Promise((_res, rej) => {
				init?.signal?.addEventListener("abort", () => rej(init.signal?.reason));
				controller.abort(new Error("operator cancelled"));
			})) as typeof fetch;
		await rejects(open().resolveApiKey("alcf", { signal: controller.signal }), /operator cancelled/);
	});
});

describe("provider transport", () => {
	const temporaryDirectories: string[] = [];
	afterEach(() => {
		for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
	});

	const sseResponse = (chunks: ReadonlyArray<Record<string, unknown>>, headers?: Record<string, string>, done = true) =>
		new Response(
			[...chunks.map((c) => `data: ${JSON.stringify(c)}`), ...(done ? ["data: [DONE]"] : []), ""].join("\n\n"),
			{
				status: 200,
				headers: { "content-type": "text/event-stream", ...Object.fromEntries(new Headers(headers)) },
			},
		);
	const completionResponse = (text: string, headers?: Record<string, string>) =>
		sseResponse(
			[
				{ model: "wire-model", choices: [{ index: 0, delta: { content: text } }] },
				{
					model: "wire-model",
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				},
			],
			headers,
		);
	const helloContext = { messages: [{ role: "user", content: "hello", timestamp: 0 }] } as unknown as Context;

	it("handles OpenAI-compatible streaming, EOF errors, model/cache/timing observations, and settlement", async () => {
		const model = synthesizeOpenAICompatModel({
			connection: {
				id: "local",
				runtime: "openai-compat",
				url: "http://localhost:1234/v1/",
				auth: { headers: { "X-Contract": "provider-wire" } },
			},
			wireModelId: "wire-model",
			kb: null,
			defaultCapabilities: { ...EMPTY_CAPABILITIES, chat: true },
			provider: "openai-compat",
		}) as Model<"openai-completions">;
		strictEqual(model.baseUrl, "http://localhost:1234/v1");
		let requestUrl = "";
		let payload: Record<string, unknown> | undefined;
		const events: AssistantMessageEvent[] = [];
		for await (const event of openAICompletionsApiProvider.streamSimple(model, helloContext, {
			apiKey: "test-key",
			onPayload: (v) => {
				payload = v as Record<string, unknown>;
				return undefined;
			},
			fetch: async (input) => {
				requestUrl = String(input);
				return completionResponse("wire-ok");
			},
		}))
			events.push(event);
		strictEqual(requestUrl, "http://localhost:1234/v1/chat/completions");
		strictEqual(payload?.model, "wire-model");
		ok(Array.isArray(payload?.messages));
		const doneEv = events.find((e) => e.type === "done");
		ok(doneEv?.type === "done");
		deepStrictEqual(doneEv.message.content, [{ type: "text", text: "wire-ok" }]);

		const eofResult = await openAICompletionsApiProvider
			.streamSimple(
				litellmRuntime.synthesizeModel(
					{ id: "gateway", runtime: "litellm", url: "http://gateway.invalid:4000" },
					"wire-model",
					null,
				) as Model<"openai-completions">,
				helloContext,
				{
					apiKey: "test-key",
					fetch: async () =>
						sseResponse(
							[{ model: "wire-model", choices: [{ index: 0, delta: { content: "partial answer" } }] }],
							undefined,
							false,
						),
				},
			)
			.result();
		strictEqual(eofResult.stopReason, "error");
		ok(eofResult.errorMessage?.includes("response is incomplete"), eofResult.errorMessage);
		deepStrictEqual(eofResult.content, [{ type: "text", text: "partial answer" }]);

		const llamaModel = synthesizeOpenAICompatModel({
			connection: { id: "local", runtime: "llamacpp", url: "http://llama.invalid:8080", lifecycle: "user-managed" },
			wireModelId: "wire-model",
			kb: null,
			defaultCapabilities: { ...EMPTY_CAPABILITIES, chat: true },
			provider: "llamacpp",
		}) as Model<"openai-completions">;
		const runChunks = async (chunks: ReadonlyArray<Record<string, unknown>>, target = llamaModel) => {
			const res = await openAICompletionsApiProvider
				.streamSimple(target, helloContext, { apiKey: "test-key", fetch: async () => sseResponse(chunks) })
				.result();
			strictEqual(res.stopReason, "stop", res.errorMessage);
			return res;
		};
		const reportedChunks = [
			{ model: "served-model", choices: [{ index: 0, delta: { content: "ok" } }] },
			{
				model: "served-model",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage: {
					prompt_tokens: 100,
					completion_tokens: 5,
					total_tokens: 105,
					prompt_tokens_details: { cached_tokens: 80 },
				},
				timings: { prompt_n: 20, prompt_ms: 40, predicted_n: 5, predicted_ms: 100, cache_n: 80 },
			},
		];
		const reported = await runChunks(reportedChunks);
		deepStrictEqual(reported.responseModelIdObservation, { state: "reported", reportedModelId: "served-model" });
		deepStrictEqual([reported.usage.cacheReadField, reported.usage.cacheWriteField], ["sent", "not-applicable"]);
		deepStrictEqual(reported.backendTimings, {
			promptTokens: 100,
			cachedTokens: 80,
			predictedTokens: 5,
			promptMs: 40,
			predictedMs: 100,
			source: "llamacpp-timings",
		});

		const silent = await runChunks([
			{ choices: [{ index: 0, delta: { content: "ok" } }] },
			{
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			},
		]);
		deepStrictEqual(silent.responseModelIdObservation, { state: "not-reported" });
		deepStrictEqual(
			[silent.usage.cacheReadField, silent.usage.cacheWriteField, silent.backendTimings],
			["omitted", "omitted", undefined],
		);

		const deepseek = await runChunks([
			{
				choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
				usage: { prompt_tokens: 10000, completion_tokens: 1, total_tokens: 10001, prompt_cache_hit_tokens: 8192 },
			},
		]);
		deepStrictEqual([deepseek.usage.cacheRead, deepseek.usage.cacheReadField], [8192, "sent"]);

		const localSettled = callSettlementFromMessage(reported, "none");
		deepStrictEqual(
			[
				localSettled.usage?.input,
				localSettled.usage?.cacheRead,
				localSettled.usage?.cacheWrite,
				localSettled.cache.verdict,
			],
			[
				{ kind: "measured", value: 20, source: "provider" },
				{ kind: "measured", value: 80, source: "provider" },
				{ kind: "measured", value: 0, source: "provider" },
				"hot",
			],
		);
		const gatewayOmitted = await runChunks(
			reportedChunks,
			litellmRuntime.synthesizeModel(
				{ id: "gateway", runtime: "litellm", url: "http://gateway.example:4000" },
				"node-a/qwen4-35b-a3b",
				null,
			) as Model<"openai-completions">,
		);
		strictEqual(gatewayOmitted.usage.cacheWriteField, "omitted");
		const gatewaySettled = callSettlementFromMessage(gatewayOmitted, "none");
		deepStrictEqual(
			[
				gatewaySettled.usage?.input,
				gatewaySettled.usage?.cacheRead,
				gatewaySettled.usage?.cacheWrite,
				gatewaySettled.usage?.total,
				gatewaySettled.cache.verdict,
			],
			[
				{ kind: "unknown", reason: "provider-omitted" },
				{ kind: "measured", value: 80, source: "provider" },
				{ kind: "unknown", reason: "provider-omitted" },
				{ kind: "measured", value: 105, source: "provider" },
				"unknown",
			],
		);
	});
});
