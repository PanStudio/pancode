// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { describe, test } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { sha256Hex } from "../../src/core/hash.js";
import { installProxyFromEnv } from "../../src/core/proxy-env.js";
import { observeAnthropicResponse } from "../../src/engine/apis/anthropic-response.js";
import { splitAnthropicSystem } from "../../src/engine/apis/anthropic-system-split.js";
import { withProxyConnectionNote } from "../../src/engine/apis/proxy-connection-error.js";
import { observeResponsesModelId } from "../../src/engine/apis/responses-model-id.js";
import { observeResponsesTransport } from "../../src/engine/apis/responses-transport.js";
import { samplingOverridesOverDefaults, samplingParamsFromProfile } from "../../src/engine/apis/sampling-overrides.js";
import { systemBlocksDigest } from "../../src/engine/copilot/stream/transcript.js";
import { retryStreamOnceOnOverflow } from "../../src/engine/overflow-retry-stream.js";
import type { Api, Model } from "../../src/engine/types.js";

describe("proxy env bypass", () => {
	test("Anthropic, Responses, Codex and Ollama connection errors name the proxy without its credentials", async (t) => {
		const original = getGlobalDispatcher();
		t.after(() => setGlobalDispatcher(original));
		const written: string[] = [];
		t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
			written.push(String(chunk));
			return true;
		});
		await installProxyFromEnv({ https_proxy: "http://alice:s3cret@proxy.corp.example:3128" });
		t.mock.restoreAll();

		const failing = (api: Api) => {
			const model = { id: "m", api, provider: "p", baseUrl: "https://provider.example/v1" } as Model<Api>;
			const invoke = () => {
				const stream = createAssistantMessageEventStream();
				const error = {
					role: "assistant",
					content: [],
					api,
					provider: "p",
					model: "m",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "error",
					errorMessage: "Connection error.: connect ECONNREFUSED 10.0.0.1:3128",
					timestamp: 0,
				} as AssistantMessage;
				stream.push({ type: "error", reason: "error", error });
				stream.end(error);
				return stream;
			};
			return { model, invoke };
		};
		const anthropic = failing("anthropic-messages");
		const responses = failing("openai-responses");
		const codex = failing("openai-codex-responses");
		const results = [
			await observeAnthropicResponse(anthropic.model, undefined, anthropic.invoke).result(),
			await observeResponsesModelId(responses.model, undefined, responses.invoke).result(),
			await observeResponsesTransport(codex.model, undefined, codex.invoke).result(),
		];
		for (const message of results) {
			strictEqual(
				message.errorMessage,
				"Connection error. (through proxy http://proxy.corp.example:3128): connect ECONNREFUSED 10.0.0.1:3128",
			);
			ok((message.errorMessage ?? "").includes("proxy.corp.example:3128"));
			ok(!(message.errorMessage ?? "").includes("s3cret"));
			ok(!(message.errorMessage ?? "").includes("alice"));
		}
		// Ollama's native client surfaces undici's bare `fetch failed`.
		const ollama = withProxyConnectionNote("fetch failed", "https://ollama.example/") ?? "";
		ok(ollama.startsWith("fetch failed (through proxy "), ollama);
		ok(!ollama.includes("s3cret"));
		strictEqual(withProxyConnectionNote("fetch failed", "http://127.0.0.1:11434"), "fetch failed");
		strictEqual(withProxyConnectionNote("HTTP 400: bad request", "https://provider.example/"), "HTTP 400: bad request");
	});
});

describe("provider wire", () => {
	const usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const message = (stopReason: "stop" | "error", errorMessage?: string): AssistantMessage => ({
		role: "assistant",
		content: stopReason === "stop" ? [{ type: "text", text: "recovered" }] : [],
		api: "anthropic-messages",
		provider: "p",
		model: "m",
		usage,
		stopReason,
		...(errorMessage !== undefined ? { errorMessage } : {}),
		timestamp: 0,
	});

	test("the pinned prefix splits into its own cached block only while Anthropic's four breakpoints allow it", () => {
		const pinned = "PanCode install prefix. ".repeat(8);
		const prefix = { chars: pinned.length, hash: sha256Hex(pinned) };
		const cached = { type: "ephemeral" };
		const system = [{ type: "text", text: `${pinned}project tail`, cache_control: cached }];
		const user = { role: "user", content: [{ type: "text", text: "hi", cache_control: cached }] };
		const roomy = { system, messages: [user] };
		deepStrictEqual(splitAnthropicSystem(roomy, prefix), {
			system: [
				{ type: "text", text: pinned, cache_control: cached },
				{ type: "text", text: "project tail", cache_control: cached },
			],
			messages: [user],
		});
		// One system, two tool and one message breakpoint already make four; a fifth would be rejected by the API.
		const full = {
			system,
			tools: [
				{ name: "a", cache_control: cached },
				{ name: "b", cache_control: cached },
			],
			messages: [user],
		};
		strictEqual(splitAnthropicSystem(full, prefix), full);
	});

	test("a Responses gateway that is not api.openai.com keeps the request on its own HTTP transport", () => {
		const options = { sessionId: "ses-gateway" };
		const seen: unknown[] = [];
		const invoke = (passed: unknown) => {
			seen.push(passed);
			return createAssistantMessageEventStream();
		};
		for (const baseUrl of ["http://127.0.0.1:4000/v1", "https://gateway.example/openai/v1"]) {
			const model = { id: "m", api: "openai-responses", provider: "p", baseUrl } as Model<Api>;
			observeResponsesTransport(model, options, invoke);
		}
		strictEqual(seen.length, 2);
		for (const passed of seen) strictEqual(passed, options);
	});

	test("llama-style samplers reach only the runtimes that accept them", () => {
		const profile = { topP: 0.9, topK: 20, minP: 0.05, repeatPenalty: 1.1, presencePenalty: 0.5 };
		for (const runtime of ["openai-compat", "litellm", "lmstudio", "anthropic"])
			deepStrictEqual(samplingParamsFromProfile(profile, runtime), { top_p: 0.9, presence_penalty: 0.5 }, runtime);
		deepStrictEqual(samplingParamsFromProfile(profile, "llamacpp"), {
			top_p: 0.9,
			top_k: 20,
			min_p: 0.05,
			repeat_penalty: 1.1,
			presence_penalty: 0.5,
		});
		deepStrictEqual(samplingParamsFromProfile(profile, "vllm"), {
			top_p: 0.9,
			top_k: 20,
			min_p: 0.05,
			repetition_penalty: 1.1,
			presence_penalty: 0.5,
		});
	});

	test("a recommended sampler never overwrites a route's served defaults unless a role or run asks for it", () => {
		const target = { temperature: 0.6, topK: 20 };
		deepStrictEqual(
			samplingOverridesOverDefaults({
				target,
				servedDefaults: undefined,
				controlRuntime: "llamacpp",
				explicitRunOverride: {},
			}),
			{ samplingParams: {} },
		);
		deepStrictEqual(
			samplingOverridesOverDefaults({
				target,
				servedDefaults: undefined,
				roleOverride: { temperature: 0.2 },
				controlRuntime: "llamacpp",
				explicitRunOverride: {},
			}),
			{ temperature: 0.2, samplingParams: {} },
		);
	});

	test("a Copilot system block carrying a field outside the transcript identity has no digest", () => {
		const block = { content: "pinned layer", isStatic: true, cacheBreakpoint: true };
		strictEqual(typeof systemBlocksDigest([block]), "string");
		strictEqual(systemBlocksDigest([{ ...block, cacheControl: { type: "ephemeral" } }]), null);
	});

	test("a context overflow before any output is retried once on the recovered request", async () => {
		const overflow = message("error", "prompt is too long: 213462 tokens > 200000 maximum");
		const source = createAssistantMessageEventStream();
		source.push({ type: "start", partial: overflow });
		source.push({ type: "error", reason: "error", error: overflow });
		source.end(overflow);
		let recovered = 0;
		const output = retryStreamOnceOnOverflow(source, () => {
			recovered++;
			const retry = createAssistantMessageEventStream();
			const done = message("stop");
			retry.push({ type: "done", reason: "stop", message: done });
			retry.end(done);
			return retry;
		});
		const result = await output.result();
		strictEqual(recovered, 1);
		strictEqual(result.stopReason, "stop");
		deepStrictEqual(result.content, [{ type: "text", text: "recovered" }]);
	});
});
