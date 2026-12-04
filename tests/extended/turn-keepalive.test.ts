// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Hosted prompt-cache keepalive (#423): which routes refresh, when, and when the turn's wait is not PanCode's. */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import type { PendingTelemetry } from "../../src/core/telemetry/producer.js";
import { registerTelemetrySink } from "../../src/core/telemetry/producer.js";
import openaiCodex from "../../src/domains/providers/runtimes/cloud/openai-codex.js";
import {
	CACHE_KEEPALIVE_MIN_SAVINGS_NANO_AIU,
	type CacheKeepaliveReply,
	type CacheKeepaliveRequest,
	cacheKeepaliveOptions,
	cacheKeepaliveRoute,
	replayCacheKeepalive,
} from "../../src/engine/cache-keepalive.js";
import type { EngineModel } from "../../src/engine/types.js";
import {
	createTurnKeepalive,
	type KeepaliveRefresh,
	type TurnKeepaliveDeps,
} from "../../src/session-control/turn-keepalive.js";
import type { AgentRuntime } from "../../src/session-control/turn-state.js";

function model(api: string, overrides: Partial<EngineModel> = {}): EngineModel {
	return {
		id: "fixture",
		name: "fixture",
		api,
		provider: "fixture",
		baseUrl: "https://fixture.invalid",
		reasoning: false,
		input: ["text"],
		contextWindow: 1_000_000,
		maxTokens: 64_000,
		cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
		...overrides,
	} as EngineModel;
}

const claude = model("anthropic-messages", { promptCache: { short: 300, long: 3600 } });
const request = (m: EngineModel): CacheKeepaliveRequest => ({ model: m, context: { messages: [] }, options: {} });
const reply = (input: number, cacheRead: number): CacheKeepaliveReply => ({
	stopReason: "stop",
	usage: {
		input,
		output: 1,
		cacheRead,
		cacheWrite: 0,
		totalTokens: input + cacheRead + 1,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
});

function harness(overrides: Partial<TurnKeepaliveDeps> = {}) {
	let clock = 0;
	const pending: Array<{ at: number; fire: () => void }> = [];
	const refreshes: KeepaliveRefresh[] = [];
	const runtime = { runtimeResolution: { pricedBy: "catalog" } } as unknown as AgentRuntime;
	const keepalive = createTurnKeepalive({
		enabled: () => true,
		isTurnActive: () => true,
		waitsOnOperator: () => false,
		hasAttachedDispatch: () => true,
		isCurrentRuntime: () => true,
		canSpend: () => true,
		record: (_runtime, refresh) => refreshes.push(refresh),
		replay: async () => reply(0, 200_000),
		now: () => clock,
		timers: {
			set: (fire, ms) => {
				const entry = { at: clock + ms, fire };
				pending.push(entry);
				return entry;
			},
			clear: (handle) => {
				const index = pending.indexOf(handle as (typeof pending)[number]);
				if (index >= 0) pending.splice(index, 1);
			},
		},
		...overrides,
	});
	const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
	/** Advance to the next armed timer and let its refresh finish. */
	const advance = async (): Promise<number | null> => {
		const next = pending.shift();
		if (!next) return null;
		clock = next.at;
		next.fire();
		await settle();
		return next.at;
	};
	const follow = async (m: EngineModel) => {
		keepalive.noteRequest(runtime, request(m), { result: async () => reply(150_000, 50_000) });
		await settle();
	};
	return { keepalive, refreshes, advance, follow };
}

/** A Codex SSE request body as sent: Pi zstd-compresses it where Node can. */
function codexBody(init: RequestInit | undefined): unknown {
	const raw = Buffer.from(init?.body as Uint8Array);
	const zstd = new Headers(init?.headers).get("content-encoding") === "zstd";
	return JSON.parse((zstd ? zstdDecompressSync(raw) : raw).toString("utf8"));
}

test("routes refresh only where the output is capped and the cache lifetime is known", () => {
	deepStrictEqual(cacheKeepaliveRoute(request(claude)), { ok: true, ttlMs: 300_000, delayMs: 270_000, outputTokens: 1 });
	const responses = cacheKeepaliveRoute(request(model("openai-responses")));
	deepStrictEqual(responses, { ok: true, ttlMs: 300_000, delayMs: 270_000, outputTokens: 16 });
	const extended = cacheKeepaliveRoute({ ...request(model("openai-responses")), options: { cacheRetention: "long" } });
	strictEqual(extended.ok && extended.ttlMs, 24 * 60 * 60_000);
	// In explicit prompt-cache mode Pi asks for `ttl: "30m"` instead of the 24-hour retention.
	const explicit = model("openai-responses", {
		compat: { supportsExplicitPromptCacheMode: true },
	} as Partial<EngineModel>);
	const thirty = cacheKeepaliveRoute({ ...request(explicit), options: { cacheRetention: "long" } });
	strictEqual(thirty.ok && thirty.ttlMs, 30 * 60_000);
	// Codex rejects retention but takes a body cap (measured 2026-10-30, #423), at OpenAI's documented floor.
	deepStrictEqual(cacheKeepaliveRoute(request(model("openai-codex-responses"))), {
		ok: true,
		ttlMs: 300_000,
		delayMs: 270_000,
		outputTokens: 16,
	});
	// Pi drops maxTokens on either Responses API when the model's compat turns max_output_tokens off.
	for (const api of ["openai-responses", "openai-codex-responses"] as const) {
		const uncapped = model(api, { compat: { supportsMaxOutputTokens: false } } as Partial<EngineModel>);
		deepStrictEqual(cacheKeepaliveRoute(request(uncapped)), { ok: false, reason: "output-uncapped" });
	}
	deepStrictEqual(cacheKeepaliveRoute(request(model("openai-completions"))), { ok: false, reason: "lifetime-unknown" });
	deepStrictEqual(cacheKeepaliveRoute({ ...request(claude), options: { cacheRetention: "none" } }), {
		ok: false,
		reason: "retention-none",
	});
});

test("a turn awaiting an attached dispatch refreshes its prefix before each expiry and books every refresh", async () => {
	const run = harness();
	await run.follow(claude);
	strictEqual(await run.advance(), 270_000);
	strictEqual(await run.advance(), 540_000);
	strictEqual(run.refreshes.length, 2);
	const first = run.refreshes[0];
	ok(first);
	strictEqual(first.phase, "fleet");
	strictEqual(first.promptTokens, 200_000);
	strictEqual(first.economics.unit, "usd");
	ok(first.economics.expectedSavings >= 0.05);
	strictEqual(run.keepalive.stopReason(), null);
	// The awaited request saves one miss at most, so the refreshes together never spend more than that.
	while ((await run.advance()) !== null) {}
	strictEqual(run.keepalive.stopReason(), "below-threshold");
	strictEqual(run.refreshes.length as number, 21);
	const last = run.refreshes.at(-1)?.economics;
	ok(last && last.spent + last.warm <= last.miss);
});

test("a Codex refresh sends its 16-token cap as max_output_tokens after the turn's own payload edits", async () => {
	const codex = openaiCodex.synthesizeModel(
		{ id: "fixture", runtime: "openai-codex", url: "https://codex.invalid/backend-api" },
		"gpt-6-luna",
		null,
	);
	const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } }));
	const bodies: Array<Record<string, unknown>> = [];
	const fetch = async (_url: unknown, init?: RequestInit) => {
		bodies.push(codexBody(init) as Record<string, unknown>);
		const response = { id: "resp_1", status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 1 } };
		const events = [{ type: "response.completed", response }];
		return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	};
	const turn: CacheKeepaliveRequest = {
		model: codex,
		context: { systemPrompt: "# Identity", messages: [{ role: "user", content: "Task", timestamp: 1 }] },
		options: {
			apiKey: `e30.${claims.toString("base64url")}.signature`,
			transport: "sse",
			fetch,
			onPayload: async (payload: unknown) => ({ ...(payload as object), tool_choice: "auto" }),
		} as never,
	};
	const route = cacheKeepaliveRoute(turn);
	if (!route.ok) throw new Error(route.reason);
	strictEqual(route.outputTokens, 16);
	strictEqual(cacheKeepaliveOptions(turn, route.outputTokens, new AbortController().signal).maxRetries, 0);
	await replayCacheKeepalive(turn, route.outputTokens, new AbortController().signal);
	strictEqual(bodies[0]?.max_output_tokens, 16);
	strictEqual(bodies[0]?.tool_choice, "auto");
});

test("the keepalive stands down without a known lifetime, for cheap prefixes, settled turns and waits a person owns", async () => {
	const unknown = harness();
	await unknown.follow(model("openai-completions"));
	strictEqual(await unknown.advance(), null);
	strictEqual(unknown.keepalive.stopReason(), "lifetime-unknown");

	const cheap = harness();
	await cheap.follow(
		model("anthropic-messages", {
			promptCache: { short: 300 },
			cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
		}),
	);
	await cheap.advance();
	strictEqual(cheap.refreshes.length, 0);
	strictEqual(cheap.keepalive.stopReason(), "below-threshold");

	// Only a read count the provider sent proves a miss; an omitted one is unknown.
	const zero = reply(200_000, 0);
	const missed = harness({
		replay: async () => ({ ...zero, usage: { ...zero.usage, cacheReadField: "sent" } as never }),
	});
	await missed.follow(claude);
	await missed.advance();
	strictEqual(await missed.advance(), null);
	strictEqual(missed.refreshes.length, 1);
	strictEqual(missed.keepalive.stopReason(), "refresh-missed");
	const omitted = harness({ replay: async () => zero });
	await omitted.follow(claude);
	await omitted.advance();
	strictEqual(omitted.keepalive.stopReason(), null);

	const settled = harness({ isTurnActive: () => false });
	await settled.follow(claude);
	await settled.advance();
	strictEqual(settled.keepalive.stopReason(), "turn-settled");

	const asked = harness({ waitsOnOperator: () => true });
	await asked.follow(claude);
	await asked.advance();
	strictEqual(asked.refreshes.length, 0);
	strictEqual(asked.keepalive.stopReason(), "operator-wait");
});

test("a journaled refresh carries its call identity so legacy accounting skips it (#434)", async () => {
	const records: PendingTelemetry[] = [];
	const unregister = registerTelemetrySink("keepalive-session", { enqueue: (record) => records.push(record) > 0 });
	try {
		const run = harness({
			callJournal: () => ({
				origin: { id: "keepalive-session", cwdHash: "fixture" },
				acquire: async () => ({
					context: { sessionId: "keepalive-session", agent: { role: "prewarm", id: "keepalive-session" } },
					journaled: true,
					release: async () => {},
				}),
				role: "prewarm",
				connectionId: "fixture-target",
				runtimeId: "fixture-runtime",
				pricedBy: "catalog",
			}),
		});
		await run.follow(claude);
		await run.advance();
		await new Promise<void>((resolve) => setImmediate(resolve));
		const call = run.refreshes[0]?.call;
		ok(call);
		deepStrictEqual(
			records.map((record) => [record.kind, record.ctx.callId, record.ctx.agent.role]),
			[
				["call.started", call.callId, "prewarm"],
				["call.settled", call.callId, "prewarm"],
			],
		);
	} finally {
		unregister();
	}
});

test("chat.cacheKeepalive ships enabled by default", () => {
	strictEqual(DEFAULT_SETTINGS.chat.cacheKeepalive, true);
});

test("the Copilot nAIU gate admits and refuses on the 1.25e9 nAIU threshold without USD budget checks", async () => {
	const haiku = model("copilot-sdk", {
		id: "claude-haiku-5.5",
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		copilotListingBilling: {
			priceUnit: "ai_credits",
			tokenPrices: {
				inputPrice: 10,
				outputPrice: 50,
				cacheReadPrice: 1,
				cacheWritePrice: 12.5,
				maxPromptTokens: 100_000,
				batchSize: 1_000_000,
			},
		},
	} as Partial<EngineModel>);
	strictEqual(CACHE_KEEPALIVE_MIN_SAVINGS_NANO_AIU, 1_250_000_000);
	deepStrictEqual(cacheKeepaliveRoute(request(haiku)), { ok: true, ttlMs: 300_000, delayMs: 270_000, outputTokens: 1 });

	const copilotRuntime = { runtimeResolution: { pricedBy: "none" } } as unknown as AgentRuntime;
	const runWithPrompt = async (promptTokens: number) => {
		const records: PendingTelemetry[] = [];
		const unregister = registerTelemetrySink("copilot-ka", { enqueue: (record) => records.push(record) > 0 });
		let clock = 0;
		const pending: Array<{ at: number; fire: () => void }> = [];
		const refreshes: KeepaliveRefresh[] = [];
		let budgetChecked = false;
		const keepalive = createTurnKeepalive({
			enabled: () => true,
			isTurnActive: () => true,
			waitsOnOperator: () => false,
			hasAttachedDispatch: () => true,
			isCurrentRuntime: () => true,
			canSpend: () => {
				budgetChecked = true;
				return false;
			},
			callJournal: () => ({
				origin: { id: "copilot-ka", cwdHash: "fixture" },
				acquire: async () => ({
					context: { sessionId: "copilot-ka", agent: { role: "prewarm", id: "copilot-ka" } },
					journaled: true,
					release: async () => {},
				}),
				role: "prewarm",
				connectionId: "copilot",
				runtimeId: "copilot-sdk",
				pricedBy: "none",
			}),
			record: (_runtime, refresh) => refreshes.push(refresh),
			replay: async () => ({
				...reply(0, promptTokens),
				usage: { ...reply(0, promptTokens).usage, reportedFields: ["input", "output", "cacheRead", "cacheWrite"] } as never,
				copilotBilling: { premiumRequests: 0, nanoAiu: promptTokens * 1_000 + 50_000, modelCalls: 1 },
			}),
			now: () => clock,
			timers: {
				set: (fire, ms) => {
					const entry = { at: clock + ms, fire };
					pending.push(entry);
					return entry;
				},
				clear: (handle) => {
					const index = pending.indexOf(handle as (typeof pending)[number]);
					if (index >= 0) pending.splice(index, 1);
				},
			},
		});
		try {
			keepalive.noteRequest(copilotRuntime, request(haiku), { result: async () => reply(promptTokens, 0) });
			await new Promise<void>((resolve) => setImmediate(resolve));
			const next = pending.shift();
			if (next) {
				clock = next.at;
				next.fire();
				await new Promise<void>((resolve) => setImmediate(resolve));
			}
			return { keepalive, refreshes, budgetChecked, records };
		} finally {
			unregister();
		}
	};

	// Small Haiku prefix (20k tokens -> ~209.95M nAIU savings < 1.25B) is refused.
	const small = await runWithPrompt(20_000);
	strictEqual(small.refreshes.length, 0);
	strictEqual(small.keepalive.stopReason(), "below-threshold");
	strictEqual(small.budgetChecked, false);

	// Large Haiku prefix (120k tokens -> 1.25995B nAIU savings >= 1.25B) is admitted, skips USD ceiling, and journals nAIU.
	const large = await runWithPrompt(120_000);
	strictEqual(large.refreshes.length, 1);
	strictEqual(large.keepalive.stopReason(), null);
	strictEqual(large.budgetChecked, false);
	strictEqual(large.refreshes[0]?.economics.unit, "nano-aiu");
	ok((large.refreshes[0]?.economics.expectedSavings ?? 0) >= CACHE_KEEPALIVE_MIN_SAVINGS_NANO_AIU);
	const settled = large.records.find((record) => record.kind === "call.settled");
	ok(settled && settled.kind === "call.settled");
	strictEqual(settled.data.billing?.nanoAiu.kind, "measured");
	if (settled.data.billing?.nanoAiu.kind === "measured") {
		strictEqual(settled.data.billing.nanoAiu.value, 120_050_000);
	}
});

test("Copilot keepalive accumulates spend in nAIU from the billing echo and fails closed on premium billing", async () => {
	const opus = model("copilot-sdk", {
		id: "claude-opus-5.5",
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		copilotListingBilling: {
			priceUnit: "ai_credits",
			tokenPrices: {
				inputPrice: 400,
				outputPrice: 2000,
				cacheReadPrice: 20,
				cacheWritePrice: 500,
				maxPromptTokens: 200_000,
				batchSize: 1_000_000,
			},
		},
	} as Partial<EngineModel>);
	const copilotRuntime = { runtimeResolution: { pricedBy: "none" } } as unknown as AgentRuntime;

	// 20k tokens on Opus: miss = 9.6B nAIU, warm = 402M nAIU. Each echo of 4B nAIU leaves 5.198B then 1.198B (< 1.25B).
	const makeRun = (replayFn: NonNullable<TurnKeepaliveDeps["replay"]>) => {
		let clock = 0;
		const pending: Array<{ at: number; fire: () => void }> = [];
		const refreshes: KeepaliveRefresh[] = [];
		const keepalive = createTurnKeepalive({
			enabled: () => true,
			isTurnActive: () => true,
			waitsOnOperator: () => false,
			hasAttachedDispatch: () => true,
			isCurrentRuntime: () => true,
			canSpend: () => true,
			record: (_runtime, refresh) => refreshes.push(refresh),
			replay: replayFn,
			now: () => clock,
			timers: {
				set: (fire, ms) => {
					const entry = { at: clock + ms, fire };
					pending.push(entry);
					return entry;
				},
				clear: (handle) => {
					const index = pending.indexOf(handle as (typeof pending)[number]);
					if (index >= 0) pending.splice(index, 1);
				},
			},
		});
		const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
		const advance = async () => {
			const next = pending.shift();
			if (!next) return null;
			clock = next.at;
			next.fire();
			await settle();
			return next.at;
		};
		const follow = async () => {
			keepalive.noteRequest(copilotRuntime, request(opus), { result: async () => reply(20_000, 0) });
			await settle();
		};
		return { keepalive, refreshes, advance, follow };
	};

	const acc = makeRun(async () => ({
		...reply(0, 20_000),
		usage: { ...reply(0, 20_000).usage, reportedFields: ["input", "output", "cacheRead", "cacheWrite"] } as never,
		copilotBilling: { premiumRequests: 0, nanoAiu: 4_000_000_000, modelCalls: 1 },
	}));
	await acc.follow();
	while ((await acc.advance()) !== null) {}
	strictEqual(acc.refreshes.length, 2);
	strictEqual(acc.refreshes[0]?.economics.spent, 0);
	strictEqual(acc.refreshes[1]?.economics.spent, 4_000_000_000);
	strictEqual(acc.keepalive.stopReason(), "below-threshold");

	// Fail closed for the rest of the session if a refresh bills a premium request.
	const billed = makeRun(async () => ({
		...reply(0, 20_000),
		usage: { ...reply(0, 20_000).usage, reportedFields: ["input", "output", "cacheRead", "cacheWrite"] } as never,
		copilotBilling: { premiumRequests: 1, nanoAiu: 402_000_000, modelCalls: 1 },
	}));
	await billed.follow();
	await billed.advance();
	strictEqual(billed.refreshes.length, 1);
	strictEqual(billed.keepalive.stopReason(), "disabled");
	// Subsequent requests in the same session stay latched off.
	await billed.follow();
	strictEqual(await billed.advance(), null);
	strictEqual(billed.keepalive.stopReason(), "disabled");
});
