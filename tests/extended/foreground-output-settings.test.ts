// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { type LoadResult, loadDomains } from "../../src/core/domain-loader.js";
import { createConfigDomainModule } from "../../src/domains/config/module.js";
import { ProvidersDomainModule } from "../../src/domains/providers/module.js";
import openaiCodex from "../../src/domains/providers/runtimes/cloud/openai-codex.js";
import { engineMainStreamSimple, engineStreamSimple } from "../../src/engine/api-registry.js";
import {
	anchorContextAtInputTokens,
	LOCAL_CONTEXT_OVERFLOW_PREFIX,
	resolveReservedOutputTokens,
	setGlobalDefaultMaxOutputTokens,
} from "../../src/engine/apis/output-budget.js";
import { type ChatLoop, createChatLoop } from "../../src/session-control/chat-loop.js";
import { startCaptureServer } from "../harness/context-capture.js";
import { closeServer, startOpenAICompatFixture } from "../harness/openai-compat-fixture.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

/** A Codex SSE request body as sent: Pi zstd-compresses it where Node can. */
function codexBody(init: RequestInit | undefined): unknown {
	const raw = Buffer.from(init?.body as Uint8Array);
	const zstd = new Headers(init?.headers).get("content-encoding") === "zstd";
	return JSON.parse((zstd ? zstdDecompressSync(raw) : raw).toString("utf8"));
}

test("foreground requests use the effective output budget when the existing session changes settings", async () => {
	const env = await isolatePancodeEnv("pancode-foreground-output-");
	const fixture = await startOpenAICompatFixture("Complete.");
	let loaded: LoadResult | undefined;
	let loop: ChatLoop | undefined;
	try {
		process.env.PANCODE_TEST_OPENAI_KEY = "fixture-key";
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.connections = [
			{
				id: "fixture",
				runtime: "openai-compat",
				url: fixture.url,
				auth: { apiKeyEnvVar: "PANCODE_TEST_OPENAI_KEY" },
				wireModels: ["mock-model"],
				capabilities: { chat: true, tools: true, contextWindow: 131072, maxTokens: 32768 },
			},
		];
		settings.chat.connection = "fixture";
		settings.chat.model = "mock-model";
		settings.chat.maxOutputTokens = 32768;
		settings.chat.prewarm = false;
		loaded = await loadDomains([createConfigDomainModule(settings), ProvidersDomainModule]);
		const providers = loaded.getContract("providers");
		ok(providers);
		loop = createChatLoop({ getSettings: () => settings, providers, knownConnections: () => new Set(["fixture"]) });
		const notices: string[] = [];
		loop.onEvent((event) => {
			if (event.type === "notice") notices.push(event.text);
		});
		for (const budget of [32768, 8192, 16384]) {
			// This is the session's effective view; the providers domain keeps its
			// original saved snapshot, as it does for a session-only settings edit.
			settings.chat.maxOutputTokens = budget;
			await loop.submit("Reply Complete.");
			const requests = fixture.requests.filter((request) => request.stream === true);
			strictEqual(requests.at(-1)?.max_tokens, budget, notices.join("\n"));
			strictEqual(resolveReservedOutputTokens(32768), budget);
		}
		deepStrictEqual(
			fixture.requests.filter((request) => request.stream === true).map((request) => request.max_tokens),
			[32768, 8192, 16384],
		);
	} finally {
		loop?.dispose();
		await loaded?.stop();
		await closeServer(fixture.server);
		setGlobalDefaultMaxOutputTokens(0);
		env.restore();
	}
});

test("a Responses main turn sends the effective output budget fitted to its input, and refuses locally near full (R04)", async () => {
	const server = await startCaptureServer(() => ({ text: "Complete." }));
	const model = {
		id: "gpt-6-luna",
		name: "gpt-6-luna",
		api: "openai-responses",
		provider: "openai",
		baseUrl: `${server.url}/v1`,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 272_000,
		maxTokens: 128_000,
	} as never;
	const turn = (inputTokens: number) =>
		engineMainStreamSimple(
			model,
			anchorContextAtInputTokens(
				{
					messages: [
						{ role: "user", content: "Task", timestamp: 1 },
						{ role: "assistant", content: [], stopReason: "stop", timestamp: 2, usage: {} } as never,
						{ role: "user", content: "Next", timestamp: 3 },
					],
				},
				inputTokens,
			),
			{ apiKey: "fixture-key", pancodeInputTokens: inputTokens } as never,
		).result();
	try {
		setGlobalDefaultMaxOutputTokens(8192);
		await turn(1_000);
		setGlobalDefaultMaxOutputTokens(0);
		await turn(1_000);
		await turn(220_000);
		// Pi's clamp would send 27,904 at 240K, below its own near-full reply: refused before any request.
		const refused = await turn(240_000);
		strictEqual(refused.stopReason, "error");
		ok(refused.errorMessage?.startsWith(LOCAL_CONTEXT_OVERFLOW_PREFIX), refused.errorMessage);
		deepStrictEqual(
			server.requests.map((request) => request.body.max_output_tokens),
			[8192, 128_000, 32_768],
		);
	} finally {
		setGlobalDefaultMaxOutputTokens(0);
		await server.close();
	}
});

test("a Codex main turn and worker send their output budgets as max_output_tokens (R04)", async () => {
	const model = openaiCodex.synthesizeModel(
		{ id: "fixture", runtime: "openai-codex", url: "https://codex.invalid/backend-api" },
		"gpt-6-luna",
		null,
	);
	const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } }));
	const sent: unknown[] = [];
	const fetch = async (_url: unknown, init?: RequestInit) => {
		sent.push((codexBody(init) as { max_output_tokens?: unknown }).max_output_tokens);
		const response = {
			id: "resp_1",
			status: "completed",
			output: [],
			usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11, input_tokens_details: { cached_tokens: 0 } },
		};
		const events = [
			{ type: "response.created", response: { ...response, status: "in_progress" } },
			{ type: "response.completed", response },
		];
		return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	};
	const options = { apiKey: `e30.${claims.toString("base64url")}.signature`, transport: "sse", fetch };
	const context = { systemPrompt: "# Identity", messages: [{ role: "user" as const, content: "Task", timestamp: 1 }] };
	try {
		setGlobalDefaultMaxOutputTokens(8192);
		await engineMainStreamSimple(model, context, options as never).result();
		setGlobalDefaultMaxOutputTokens(0);
		await engineMainStreamSimple(model, context, options as never).result();
		await engineStreamSimple(model, context, { ...options, maxTokens: 50_000 } as never).result();
		deepStrictEqual(sent, [8192, 128_000, 50_000]);
	} finally {
		setGlobalDefaultMaxOutputTokens(0);
	}
});
