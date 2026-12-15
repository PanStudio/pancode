// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, doesNotMatch, match, notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { describe, it, test } from "node:test";
import { promisify } from "node:util";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { ExtensionHookEvent } from "@pancode/sdk/extension";
import { Type } from "typebox";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import type { ModelRunInfo } from "../../src/core/model-tier.js";
import { defaultModelTier, runtimeModelInfo, snapshotModelInfo } from "../../src/core/model-tier.js";
import { installProxyFromEnv, proxyEnvSummary, proxyForUrl } from "../../src/core/proxy-env.js";
import { protectedResidencyModels } from "../../src/core/residency-protection.js";
import { formatRouteTarget } from "../../src/core/routes.js";
import { validateSettings } from "../../src/core/settings-validate.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { hostLedger, openPeerCollective } from "../../src/domains/agentives/index.js";
import type { DispatchPrefixGroup } from "../../src/domains/dispatch/contract.js";
import {
	claimCacheLane,
	claimSharedPrefix,
	PREFIX_HOLD_CAP_MS,
	startAfterPrefixHold,
	waitForPrefixLeader,
} from "../../src/domains/dispatch/prefix-stagger.js";
import type { WorkerLedgerLink } from "../../src/domains/dispatch/worker-channel/ledger-pager.js";
import type { SpawnedWorker, SpawnedWorkerResult } from "../../src/domains/dispatch/worker-spawn.js";
import { createExtensionRuntimeHookBridge } from "../../src/domains/extensions/runtime-hook-bridge.js";
import { installExtension, listInstalledExtensions } from "../../src/domains/extensions/state.js";
import { createResourcesLoader } from "../../src/domains/hub/loader.js";
import {
	expandPromptTemplateInput,
	loadPromptTemplates,
	promptTemplateBody,
} from "../../src/domains/hub/prompts/loader.js";
import { createMiddlewareBundle } from "../../src/domains/middleware/extension.js";
import type { MiddlewareHookInput } from "../../src/domains/middleware/index.js";
import { readServedPlugins } from "../../src/domains/plugins/index.js";
import type { ProvidersContract } from "../../src/domains/providers/contract.js";
import { createProvidersBundle } from "../../src/domains/providers/extension.js";
import { offeredAsChatModel } from "../../src/domains/providers/model-discovery.js";
import type { SubscriptionVendor } from "../../src/domains/providers/model-role-map.js";
import {
	classifyModelId,
	listTierModels,
	SUBSCRIPTION_MODEL_INDEX,
	SUBSCRIPTION_VENDORS,
	subscriptionVendorForRuntime,
} from "../../src/domains/providers/model-role-map.js";
import {
	defaultRoutes,
	findSingleModelSwapWarnings,
	planRoutes,
	ROLE_WANT_TO_MODEL_TIER,
	type RouteInventory,
	type RouteInventoryConnection,
	type RouteInventoryModel,
} from "../../src/domains/providers/route-defaults.js";
import { resolveRuntimeConnection, runtimeConnectionSnapshot } from "../../src/domains/providers/runtime-resolution.js";
import litellmRuntime from "../../src/domains/providers/runtimes/protocol/litellm.js";
import openAICompatRuntime from "../../src/domains/providers/runtimes/protocol/openai-compat.js";
import { cleanupEngineSessionResources, streamSimple } from "../../src/engine/ai.js";
import { engineStreamSimple } from "../../src/engine/api-registry.js";
import { anthropicResponseStage } from "../../src/engine/apis/anthropic-response.js";
import { withProxyConnectionNote } from "../../src/engine/apis/proxy-connection-error.js";
import { modelIdStage } from "../../src/engine/apis/responses-model-id.js";
import { transportStage } from "../../src/engine/apis/responses-transport.js";
import { copyToSystemClipboard } from "../../src/engine/clipboard.js";
import {
	BRANCH_SUMMARY_PREFIX,
	BRANCH_SUMMARY_SUFFIX,
	bashExecutionToText,
	COMPACTION_SUMMARY_PREFIX,
	COMPACTION_SUMMARY_SUFFIX,
} from "../../src/engine/messages.js";
import { engineModels } from "../../src/engine/models.js";
import { parseCommandArgs, substituteArgs } from "../../src/engine/prompt-templates.js";
import type { ToolRound } from "../../src/engine/provider-payload.js";
import { applyToolRounds, streamToolRound } from "../../src/engine/provider-payload.js";
import { relayStream } from "../../src/engine/stream-relay.js";
import { truncateHead, truncateLine, truncateTail } from "../../src/engine/truncate.js";
import type { Api, EngineModel, Model } from "../../src/engine/types.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { buildExtensionRuntimeHooks, evaluateWorkerHookRequest } from "../../src/entry/extension-runtime-hooks.js";
import type { LedgerPageSource } from "../../src/lib/worker-wire/protocol.js";
import { parseWorkerHookRequest } from "../../src/lib/worker-wire/protocol.js";
import { attemptToolRounds } from "../../src/session-control/turn-runtime/stream.js";
import { createRegistry } from "../../src/tools/registry.js";
import { forkedContext, isolateDispatchState, makeDispatchBundle, restoreDispatchState } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

describe("model role map and default routes", () => {
	describe("subscription model index and classification", () => {
		it("ships dated vendor tables with source URLs, CLI discovery notes, and all 16 built-in agents", () => {
			for (const vendor of SUBSCRIPTION_VENDORS) {
				const entry = SUBSCRIPTION_MODEL_INDEX[vendor];
				ok(entry.sources.length > 0 && entry.sources.every((url) => url.startsWith("https://")));
				ok(entry.cliModelDiscovery.binary.length > 0 && entry.cliModelDiscovery.protocol.length > 0);
				strictEqual(entry.cliModelDiscovery.nonInteractiveCommand, vendor === "antigravity" ? "agy models" : null);
			}
			strictEqual(SUBSCRIPTION_MODEL_INDEX.antigravity.eligibility, "fleet-workers");
		});

		it("maps subscription runtimes and filters usage-credit and admin-opt-in models cleanly", () => {
			const runtimeCases: ReadonlyArray<readonly [string, SubscriptionVendor | null]> = [
				["anthropic-max", "claude"],
				["claude-sdk", "claude"],
				["claude-code", "claude"],
				["openai-codex", "codex"],
				["codex-cli", "codex"],
				["copilot-sdk", "copilot"],
				["antigravity", "antigravity"],
				["anthropic", null],
				["ollama", null],
				["constructor", null],
			];
			for (const [runtimeId, expected] of runtimeCases) strictEqual(subscriptionVendorForRuntime(runtimeId), expected);

			ok(!listTierModels("claude", "pro").some((m) => m.line === "fable"));
			ok(listTierModels("claude", "pro", { includeUsageCreditModels: true }).some((m) => m.id === "claude-fable-5-2"));

			const codexEnt = listTierModels("codex", "enterprise");
			ok(
				!codexEnt.some((m) => m.id === "gpt-6.2-sol" || m.id === "gpt-6.1-sol") &&
					codexEnt.some((m) => m.id === "gpt-6-sol"),
			);
			const codexEntAdmin = listTierModels("codex", "enterprise", { includeAdminOptInModels: true });
			ok(codexEntAdmin.some((m) => m.id === "gpt-6.2-sol") && codexEntAdmin.some((m) => m.id === "gpt-6.2-astra"));

			deepStrictEqual(listTierModels("claude", "unknown-tier"), []);
			deepStrictEqual(listTierModels("claude", "constructor"), []);
		});

		it("classifies known, dotted, hyphenated, dated, and alias model ids into ModelTier without misreading dates", () => {
			const neon = classifyModelId("gemini-4-neon", "copilot");
			const fable = classifyModelId("claude-fable-5.2", "copilot");
			const claudeDated = classifyModelId("claude-opus-5-20261101", "claude");
			const claudeBase = classifyModelId("claude-opus-5", "claude");
			const claudeNewer = classifyModelId("claude-opus-5-5", "claude");
			const bracket = classifyModelId("claude-opus-5-5[1m]", "claude");
			const alias = classifyModelId("opus", "claude");
			const legacy = classifyModelId("claude-3-7-sonnet-latest", "claude");
			const codexMini = classifyModelId("gpt-5.1-codex-mini", "codex");
			ok(neon && fable && claudeDated && claudeBase && claudeNewer && bracket && alias && legacy && codexMini);

			strictEqual(neon.family, "google");
			strictEqual(neon.tier, "frontier");
			strictEqual(fable.family, "anthropic");
			strictEqual(fable.tier, "frontier");
			ok(claudeNewer.rank > bracket.rank && bracket.rank > claudeBase.rank);
			ok(claudeBase.rank > claudeDated.rank && claudeDated.rank > alias.rank);
			strictEqual(legacy.tier, "standard");
			strictEqual(codexMini.tier, "small");

			for (const bad of ["claude-opus-5-5:free", "gpt-6-luna trailing garbage", "auto", "grok-4.7", "kimi-k3"]) {
				strictEqual(classifyModelId(bad, "copilot"), null);
			}
		});
	});

	it("defaultRoutes covers rules a-g, single-model swap warnings, and protectedResidencyModels", () => {
		deepStrictEqual(ROLE_WANT_TO_MODEL_TIER, { fast: "small", balanced: "standard", deep: "frontier" });
		const model = (
			id: string,
			tier: RouteInventoryModel["tier"],
			lineage: RouteInventoryModel["lineage"],
			extra: Partial<RouteInventoryModel> = {},
		): RouteInventoryModel => ({
			id,
			tier,
			lineage,
			verbs: ["chat"],
			tools: true,
			images: false,
			endpoint: null,
			singleModelEndpoint: false,
			residency: "unknown",
			dataClass: "hosted",
			...extra,
		});
		const conn = (
			id: string,
			models: RouteInventoryModel[],
			extra: Partial<RouteInventoryConnection> = {},
		): RouteInventoryConnection => ({
			id,
			runtimeId: "anthropic-max",
			runtimeTier: "cloud",
			pricing: "flat-rate",
			chatEligible: true,
			agentEligible: true,
			available: true,
			verbs: ["chat"],
			models,
			...extra,
		});
		const first = (res: ReturnType<typeof defaultRoutes>, role: string): string | null => {
			const t = res.table.routes[role]?.to[0];
			return t === undefined ? null : t === "main" ? "main" : formatRouteTarget(t);
		};

		// Rules a, b, d: local node-a + node-b single-model endpoints; shares already-loaded node-b model and never defaults main.
		const localInv: RouteInventory = {
			connections: [
				conn(
					"litellm",
					[
						model("node-a/qwen4-35b-a3b", "standard", "alibaba", {
							endpoint: "http://10.0.0.1:8000",
							singleModelEndpoint: true,
							residency: "loaded",
							images: true,
							dataClass: "yours",
						}),
						model("node-b/nemotron-30b", "standard", "nvidia", {
							endpoint: "http://10.0.0.2:1234",
							singleModelEndpoint: true,
							residency: "loaded",
							dataClass: "yours",
						}),
						model("node-b/inkling-2-mini", "small", "unknown", {
							endpoint: "http://10.0.0.2:1234",
							singleModelEndpoint: true,
							residency: "unloaded",
							dataClass: "yours",
						}),
					],
					{ runtimeId: "litellm", runtimeTier: "protocol" },
				),
			],
		};
		const localMain = { connection: "litellm", model: "node-a/qwen4-35b-a3b", thinkingLevel: null };
		const localRes = defaultRoutes(localInv, localMain);
		strictEqual(first(localRes, "main"), null);
		for (const role of ["side", "agents.fast", "agents.balanced", "agents.deep"]) {
			strictEqual(first(localRes, role), "litellm/node-b/nemotron-30b", role);
			ok(localRes.reasons[role]?.includes("already loaded"));
		}
		deepStrictEqual(defaultRoutes(localInv, localMain), localRes);
		// Rule a when main is unset: main stays unrouted.
		ok(defaultRoutes(localInv, null).unrouted.some((u) => u.role === "main"));

		// Rules c, e: single Claude subscription steps down from Opus main -> Sonnet balanced, Haiku fast.
		const claudeConn = conn(
			"claude",
			[
				model("claude-opus-5-5", "frontier", "anthropic", { images: true }),
				model("claude-opus-5", "frontier", "anthropic", { images: true }),
				model("claude-sonnet-5-5", "standard", "anthropic", { images: true }),
				model("claude-haiku-5-5", "small", "anthropic", { images: true }),
			],
			{ subscriptionVendor: "claude" },
		);
		const singleSub = defaultRoutes(
			{ connections: [claudeConn] },
			{ connection: "claude", model: "claude-opus-5-5", thinkingLevel: null },
		);
		strictEqual(first(singleSub, "side"), "claude/claude-haiku-5-5");
		strictEqual(first(singleSub, "agents.fast"), "claude/claude-haiku-5-5");
		strictEqual(first(singleSub, "agents.balanced"), "claude/claude-sonnet-5-5");
		strictEqual(first(singleSub, "agents.deep"), "claude/claude-sonnet-5-5");

		// Rule f (flat-rate): dual flat-rate Claude + Codex gives verification agents an independent lineage.
		const codexConn = conn(
			"codex",
			[
				model("gpt-6.2-sol", "frontier", "openai"),
				model("gpt-6.1-terra", "standard", "openai"),
				model("gpt-6-luna", "small", "openai"),
			],
			{ runtimeId: "openai-codex", subscriptionVendor: "codex" },
		);
		const dualFlat = defaultRoutes(
			{ connections: [claudeConn, codexConn] },
			{ connection: "claude", model: "claude-opus-5-5", thinkingLevel: null },
		);
		strictEqual(first(dualFlat, "agents.balanced"), "codex/gpt-6.1-terra");
		strictEqual(first(dualFlat, "reviewer"), "claude/claude-sonnet-5-5");
		strictEqual(first(dualFlat, "verifier"), "claude/claude-haiku-5-5");
		// #50: Codex is Hosted and off main, so side stays on main's subscription and Codex is only proposed.
		strictEqual(first(dualFlat, "side"), "claude/claude-haiku-5-5");
		deepStrictEqual(
			dualFlat.proposals.map((p) => [p.role, formatRouteTarget(p.target)]),
			[["side", "codex/gpt-6-luna"]],
		);

		// Rule f (metered): metered OpenAI beside flat-rate Claude yields proposals only, never auto-applied entries.
		const meteredOpenAi = conn(
			"openai",
			[model("gpt-5.6-terra", "standard", "openai"), model("gpt-5.6-luna", "small", "openai")],
			{ runtimeId: "openai", pricing: "metered" },
		);
		const meteredRes = defaultRoutes(
			{ connections: [claudeConn, meteredOpenAi] },
			{ connection: "claude", model: "claude-opus-5-5", thinkingLevel: null },
		);
		strictEqual(first(meteredRes, "reviewer"), null);
		deepStrictEqual(
			meteredRes.proposals.map((p) => `${p.role}=${formatRouteTarget(p.target)}`),
			["debugger=openai/gpt-5.6-terra", "reviewer=openai/gpt-5.6-terra", "verifier=openai/gpt-5.6-luna"],
		);

		// Rule g: decide and embed default only to connections implementing those verbs, else stay unrouted.
		ok(singleSub.unrouted.some((u) => u.role === "decide") && singleSub.unrouted.some((u) => u.role === "embed"));
		const verbRes = defaultRoutes(
			{
				connections: [
					claudeConn,
					conn("decider", [], { runtimeId: "systemone", chatEligible: false, agentEligible: false, verbs: ["decide"] }),
					conn("emb", [model("nomic-embed", "small", "unknown", { verbs: ["embed"], tools: false })], {
						runtimeId: "llamacpp-embed",
						runtimeTier: "local-native",
						chatEligible: false,
						agentEligible: false,
						verbs: ["embed"],
					}),
				],
			},
			{ connection: "claude", model: "claude-opus-5-5", thinkingLevel: null },
		);
		strictEqual(first(verbRes, "decide"), "decider");
		strictEqual(first(verbRes, "embed"), "emb/nomic-embed");

		// Single-model swap warnings trigger when concurrent roles target different models on one single-model endpoint.
		const swaps = findSingleModelSwapWarnings(
			[
				{ role: "side", target: { connection: "litellm", model: "node-b/inkling-2-mini", thinkingLevel: null } },
				{ role: "agents.balanced", target: { connection: "litellm", model: "node-b/nemotron-30b", thinkingLevel: null } },
			],
			localInv,
		);
		strictEqual(swaps.length, 1);
		strictEqual(swaps[0]?.endpoint, "http://10.0.0.2:1234");
		strictEqual(
			findSingleModelSwapWarnings(
				[
					{ role: "main", target: localMain },
					{ role: "side", target: { connection: "litellm", model: "node-b/nemotron-30b", thinkingLevel: null } },
				],
				localInv,
			).length,
			0,
		);

		// protectedResidencyModels covers main, compaction, judge, triage, agents and connection defaults.
		const protectedModels = protectedResidencyModels({
			connections: [{ id: "gw", defaultModel: "fallback-m" }],
			routes: {
				main: "gw/main-m",
				compaction: "gw/compact-m",
				judge: "gw/judge-m",
				triage: "gw/triage-m",
				reviewer: "gw/review-m",
			},
		});
		deepStrictEqual(protectedModels, [
			{ modelId: "main-m", role: "chat" },
			{ modelId: "compact-m", role: "memory" },
			{ modelId: "judge-m", role: "memory" },
			{ modelId: "triage-m", role: "memory" },
			{ modelId: "review-m", role: "worker" },
			{ modelId: "fallback-m", role: "connection-default" },
		]);
	});

	it("planRoutes and offeredAsChatModel exclude embedding and rerank ids when a LiteLLM probe omits mode while keeping chat models eligible", () => {
		strictEqual(offeredAsChatModel("node-b/text-embedding-qwen3-embedding-0.6b", null), false);
		strictEqual(offeredAsChatModel("node-b/bge-reranker-v2-m3", null), false);
		strictEqual(
			offeredAsChatModel("node-b/text-embedding-qwen3-embedding-0.6b", { chat: true, embeddings: true }),
			false,
		);
		strictEqual(offeredAsChatModel("node-b/custom-embed-chat", { chat: true }), true);
		strictEqual(offeredAsChatModel("node-a/qwen4-35b-a3b", null), true);

		const plan = planRoutes({
			settings: {
				connections: [
					{ id: "litellm", runtime: "litellm", url: "http://127.0.0.1:4000", defaultModel: "node-a/qwen4-35b-a3b" },
				],
				routes: { main: "litellm/node-a/qwen4-35b-a3b" },
			},
			main: { connection: "litellm", model: "node-a/qwen4-35b-a3b", thinkingLevel: null },
			runtimeFor: (id) => (id === "litellm" ? litellmRuntime : null),
			statuses: [
				{
					connection: { id: "litellm" },
					available: true,
					health: { status: "healthy" },
					discoveredModels: [
						"node-a/qwen4-35b-a3b",
						"node-b/text-embedding-qwen3-embedding-0.6b",
						"node-b/bge-reranker-v2-m3",
						"node-b/gpt-oss-20b",
						"node-b/custom-embed-chat",
					],
					probeModelCapabilities: {
						"node-b/custom-embed-chat": { chat: true },
					},
					discoveredModelEndpoints: {
						"node-a/qwen4-35b-a3b": "http://10.0.0.1:8000",
						"node-b/text-embedding-qwen3-embedding-0.6b": "http://10.0.0.2:1234",
						"node-b/bge-reranker-v2-m3": "http://10.0.0.2:1234",
						"node-b/gpt-oss-20b": "http://10.0.0.2:1234",
						"node-b/custom-embed-chat": "http://10.0.0.2:1234",
					},
				},
			],
		});

		const chatModels = new Set(
			(plan.inventory.connections[0]?.models ?? []).filter((m) => m.verbs.includes("chat")).map((m) => m.id),
		);
		strictEqual(chatModels.has("node-b/text-embedding-qwen3-embedding-0.6b"), false);
		strictEqual(chatModels.has("node-b/bge-reranker-v2-m3"), false);
		strictEqual(chatModels.has("node-a/qwen4-35b-a3b"), true);
		strictEqual(chatModels.has("node-b/gpt-oss-20b"), true);
		strictEqual(chatModels.has("node-b/custom-embed-chat"), true);

		for (const role of ["side", "agents.fast", "agents.balanced", "agents.deep"]) {
			const target = plan.table.routes[role]?.to[0];
			const chosen = target === undefined ? "" : target === "main" ? "main" : formatRouteTarget(target);
			doesNotMatch(chosen, /text-embedding|rerank/u, `${role} picked ${chosen}`);
		}
	});
});

describe("model tier metadata", () => {
	const SMALL: ModelRunInfo = {
		id: "qwen3-8b",
		connection: "local",
		contextWindow: 32_768,
		thinkingLevel: "off",
		promptCaching: true,
		tier: "small",
	};

	describe("model tier", () => {
		it("the heuristic reads the window, the size hint and the catalog", () => {
			const tier = (modelId: string, contextWindow: number, runtimeTier?: string, inCatalog = false) =>
				defaultModelTier({ modelId, contextWindow, ...(runtimeTier ? { runtimeTier } : {}), inCatalog });
			strictEqual(tier("big-model", 16_384, "cloud", true), "small");
			strictEqual(tier("qwen3-8b", 0), "small");
			strictEqual(tier("Qwen2.5-Coder-1.5B", 0, "local-native"), "small");
			// The total count of a mixture-of-experts id, never its active experts.
			strictEqual(tier("nemotron-3.5-bolt-74b-a9b-24gb", 131_072), "standard");
			strictEqual(tier("gpt-oss-120b", 131_072, "cloud", true), "standard");
			strictEqual(tier("claude-opus-5-5", 200_000, "subscription", true), "frontier");
			strictEqual(tier("gpt-6-mini", 400_000, "cloud", true), "standard");
			strictEqual(tier("claude-opus-5-5", 200_000, "protocol", false), "standard");
			strictEqual(tier("mystery", 0, "local-native"), "standard");
		});

		it("an operator override beats the heuristic and rides the worker snapshot", async (t) => {
			const env = await isolatePancodeEnv("pancode-model-tier-");
			t.after(() => env.restore());
			const parsed = validateSettings({ version: 2, models: { "llama-3.1-8b": { tier: "frontier" } } });
			deepStrictEqual(parsed.issues, []);
			deepStrictEqual(parsed.settings.models, { "llama-3.1-8b": { tier: "frontier" } });
			const refused = validateSettings({ version: 2, models: { "llama-3.1-8b": { tier: "huge" } } });
			ok(refused.issues.some((issue) => issue.path === "models.llama-3.1-8b.tier"));

			const settings = structuredClone(DEFAULT_SETTINGS);
			settings.connections = [
				{ id: "tier-heuristic", runtime: "openai-compat", url: "http://127.0.0.1:1", defaultModel: "qwen3-8b" },
				{ id: "tier-override", runtime: "openai-compat", url: "http://127.0.0.1:1", defaultModel: "llama-3.1-8b" },
			];
			settings.models = parsed.settings.models;
			const stub = dispatchStubContext({ settings, runtime: openAICompatRuntime }).getContract("providers");
			ok(stub);
			const real = createProvidersBundle(dispatchStubContext({ settings }), { getSettings: () => settings }).contract;
			const providers: ProvidersContract = {
				...stub,
				modelTierOverride: (id) => real.modelTierOverride?.(id) ?? null,
			};

			const heuristic = resolveRuntimeConnection(providers, { connectionId: "tier-heuristic" });
			ok(heuristic.ok);
			strictEqual(heuristic.connection.modelTier, "small");
			const override = resolveRuntimeConnection(providers, { connectionId: "tier-override" });
			ok(override.ok);
			strictEqual(override.connection.modelTier, "frontier");
			const snapshot = runtimeConnectionSnapshot(override.connection);
			strictEqual(snapshot.modelTier, "frontier");
			deepStrictEqual(snapshotModelInfo(snapshot), runtimeModelInfo(override.connection));
			strictEqual(runtimeModelInfo(override.connection).id, "llama-3.1-8b");
			strictEqual(runtimeModelInfo(override.connection).connection, "tier-override");
		});
	});

	describe("hook inputs carry the model", () => {
		it("tool hooks, api 2 events and a worker's call each see the model that runs", async (t) => {
			const env = await isolatePancodeEnv("pancode-model-hooks-");
			t.after(() => env.restore());
			const source = path.join(env.dir, "source");
			const workspace = path.join(env.dir, "workspace");
			mkdirSync(source);
			mkdirSync(workspace);
			writeFileSync(
				path.join(source, "pancode-extension.json"),
				JSON.stringify({
					id: "tiers",
					name: "Tiers",
					version: "1.0.0",
					description: "Reads the model a call runs on",
					runtime: {
						api: 2,
						entrypoint: "extension.mjs",
						hooks: [{ on: "before_tool", tools: ["read"], timeoutMs: 1000, onTimeout: "pass", onError: "pass" }],
					},
				}),
			);
			writeFileSync(path.join(source, "extension.mjs"), "export default () => {};\n");
			ok(installExtension(source, { cwd: workspace, scope: "user" }).extension?.loadable);
			const events: ExtensionHookEvent[] = [];
			const bridge = createExtensionRuntimeHookBridge();
			bridge.bind({
				hook: async (_id, event) => {
					events.push(event);
					return { kind: "ok", effects: [] };
				},
				notify: () => {},
			});
			const hooks = buildExtensionRuntimeHooks(
				listInstalledExtensions(readServedPlugins, workspace, { all: true }),
				bridge,
				{
					generation: 1,
					recordReceipt: () => {},
				},
			);
			const inputs: MiddlewareHookInput[] = [];
			const middleware = createMiddlewareBundle({
				registrations: [
					...hooks.registrations,
					{
						id: "capture",
						description: "captures tool hook inputs",
						hooks: ["before_tool"],
						evaluate: (input) => {
							inputs.push(input);
							return [];
						},
					},
				],
			}).contract;
			const registry = createRegistry({ safety: createWorkerSafety({ cwd: workspace }), middleware });
			registry.register({
				name: ToolNames.Read,
				description: "Read fixture",
				parameters: Type.Object({ path: Type.String() }),
				baseActionClass: "read",
				run: async () => ({ kind: "ok", output: "x" }),
			});
			const verdict = await registry.invoke({ tool: ToolNames.Read, args: { path: "a.md" } }, { model: SMALL });
			strictEqual(verdict.kind, "ok");
			deepStrictEqual(inputs[0]?.model, SMALL);
			strictEqual(inputs[0]?.modelId, "qwen3-8b");
			deepStrictEqual(events[0]?.model, SMALL);

			// A worker's call names the worker's own model, not the session's.
			const workerModel: ModelRunInfo = { ...SMALL, id: "gpt-6-luna", connection: "openai-codex", tier: "frontier" };
			const request = parseWorkerHookRequest({
				requestId: "r1",
				hookId: "extension:tiers:before_tool:0",
				point: "before_tool",
				tool: "read",
				model: workerModel,
			});
			ok(request);
			strictEqual(parseWorkerHookRequest({ ...request, model: { ...workerModel, tier: "huge" } }), null);
			await evaluateWorkerHookRequest(
				request,
				hooks.workerEvaluators.get(request.hookId),
				undefined,
				{ runId: "run-1", sessionId: null },
				() => {},
			);
			deepStrictEqual(events[1]?.model, workerModel);
		});
	});

	describe("template variants", () => {
		it("a template renders its small variant for a small model and standard otherwise", async (t) => {
			const env = await isolatePancodeEnv("pancode-template-variants-");
			t.after(() => env.restore());
			const root = path.join(env.dir, "prompts");
			mkdirSync(path.join(root, "bodies"), { recursive: true });
			// A non-.md body file, so the prompt root does not load it as a template of its own.
			writeFileSync(path.join(root, "bodies", "plan.standard.txt"), "Plan $1 in your own way.\n");
			writeFileSync(
				path.join(root, "plan.md"),
				[
					"---",
					"description: Plan a section",
					"variants:",
					"  small: |",
					"    Plan $1 in three steps. Step 1: read the outline.",
					"  standard: { file: bodies/plan.standard.txt }",
					"---",
					"Plan $1.",
				].join("\n"),
			);
			writeFileSync(path.join(root, "plain.md"), "---\ndescription: No variants\n---\nJust $1.\n");
			const templates = loadPromptTemplates({ roots: [{ path: root, scope: "project", trusted: true }] });
			deepStrictEqual(templates.diagnostics, []);
			const expand = (line: string, tier?: "small" | "standard" | "frontier") =>
				expandPromptTemplateInput(line, templates, tier ? { tier } : {});

			const small = expand("/plan intro", "small");
			ok(small.expanded);
			strictEqual(small.text, "Plan intro in three steps. Step 1: read the outline.");
			strictEqual(small.variant, "small");
			const frontier = expand("/plan intro", "frontier");
			ok(frontier.expanded);
			strictEqual(frontier.text, "Plan intro in your own way.");
			strictEqual(frontier.variant, "standard");
			const unknown = expand("/plan intro");
			ok(unknown.expanded);
			strictEqual(unknown.text, "Plan intro in your own way.");
			const plain = expand("/plain intro", "small");
			ok(plain.expanded);
			strictEqual(plain.text, "Just intro.");
			strictEqual(plain.variant, undefined);
			deepStrictEqual(promptTemplateBody({ content: "main", variants: { small: "s" } }, "frontier"), { body: "main" });

			// Without a tier of its own, the resources loader follows the session's chat model.
			const project = path.join(env.dir, "project");
			mkdirSync(path.join(project, ".pancode", "prompts"), { recursive: true });
			writeFileSync(
				path.join(project, ".pancode", "prompts", "outline.md"),
				"---\nvariants:\n  small: Outline $1 step by step.\n---\nOutline $1.\n",
			);
			const loader = createResourcesLoader({ cwd: project, modelTier: () => "small" });
			const viaLoader = loader.expandPromptTemplate("/outline intro", project);
			ok(viaLoader.expanded);
			strictEqual(viaLoader.text, "Outline intro step by step.");
			const explicit = loader.expandPromptTemplate("/outline intro", project, { tier: "frontier" });
			ok(explicit.expanded);
			strictEqual(explicit.text, "Outline intro.");
		});
	});
});

describe("anthropic thread idle", () => {
	type Context = Parameters<typeof streamSimple>[1];
	type Body = {
		messages: unknown[];
		system?: unknown;
		tools?: Array<{ strict?: boolean }>;
		thread?: Record<string, unknown>;
	};

	test("idle threads restart once with full context, without disturbing warm requests or keepalives", async (t) => {
		const env = await isolatePancodeEnv("pancode-thread-idle-");
		t.after(() => env.restore());
		delete process.env.PANCODE_PROVIDER_DUMP_PATH;
		let monotonic = 0;
		let wall = 1_000_000;
		t.mock.method(performance, "now", () => monotonic);
		t.mock.method(Date, "now", () => wall);
		const bodies: Body[] = [];
		const headers: Headers[] = [];
		const serverReplies = new Map<string, { monotonic: number; wall: number }>();
		let rejectNext: "expired" | "unsupported" | "failed" | "strict" | undefined;
		const fetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const body = JSON.parse(String(init?.body)) as Body;
			bodies.push(body);
			headers.push(new Headers(init?.headers));
			const previousId = body.thread?.previous_message_id;
			const previous = typeof previousId === "string" ? serverReplies.get(previousId) : undefined;
			if (
				!rejectNext &&
				body.thread?.type === "continue" &&
				(!previous || monotonic - previous.monotonic >= 300_000 || wall - previous.wall >= 300_000)
			) {
				rejectNext = "expired";
			}
			if (rejectNext) {
				const rejection = rejectNext;
				rejectNext = undefined;
				return new Response(
					JSON.stringify({
						type: "error",
						error: {
							type: rejection === "expired" ? "not_found_error" : "invalid_request_error",
							message: rejection === "strict" ? "The compiled grammar is too large" : rejection,
							details: {
								error_code:
									rejection === "expired"
										? "thread_not_found"
										: rejection === "failed" || rejection === "strict"
											? "overloaded"
											: "thread_unsupported_request",
							},
						},
					}),
					{
						status: rejection === "expired" ? 404 : rejection === "failed" ? 503 : 400,
						headers: { "content-type": "application/json", "retry-after-ms": "0" },
					},
				);
			}
			const id = `msg_${bodies.length}`;
			serverReplies.set(id, { monotonic, wall });
			const events = [
				{
					type: "message_start",
					message: {
						id,
						model: "claude-fixture",
						role: "assistant",
						type: "message",
						content: [],
						stop_reason: null,
						usage: { input_tokens: 10, output_tokens: 0 },
					},
				},
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `reply ${bodies.length}` } },
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
				{ type: "message_stop" },
			];
			const sse = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		};
		const model: EngineModel = {
			api: "anthropic-messages",
			provider: "anthropic",
			id: "claude-fixture",
			name: "claude-fixture",
			baseUrl: "https://api.anthropic.com",
			compat: { supportsStrictTools: true },
			reasoning: false,
			input: ["text"],
			contextWindow: 200000,
			maxTokens: 1000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		const advance = (ms: number) => {
			monotonic += ms;
			wall += ms;
		};

		for (const apiKey of ["fixture", "sk-ant-oat-fixture"]) {
			const sessionId = `thread-idle-${apiKey}`;
			t.after(() => cleanupEngineSessionResources(sessionId));
			const context: Context = {
				systemPrompt: "Fixture system prompt.",
				messages: [],
				tools: [
					{
						name: "probe",
						description: "Probe the fixture.",
						parameters: Type.Object({ path: Type.String() }),
						constrainedSampling: { type: "json_schema", strict: "prefer" },
					},
				],
			};
			const options = {
				apiKey,
				sessionId,
				cacheRetention: "long" as const,
				maxTokens: 100,
				maxRetries: 0,
				fetch,
			};
			const send = async (disableContinuation = false) => {
				const reply = await streamSimple(model, context, { ...options, disableContinuation }).result();
				strictEqual(reply.stopReason, "stop", reply.errorMessage);
				return reply;
			};
			const ask = async (text: string) => {
				context.messages.push({ role: "user", content: text, timestamp: 0 });
				const reply = await send();
				context.messages.push(reply);
				return bodies.at(-1);
			};

			strictEqual((await ask("first"))?.thread?.type, "create");
			let previousId = `msg_${bodies.length}`;
			for (const text of ["second", "third"]) {
				advance(240_000);
				const continued = await ask(text);
				deepStrictEqual(continued?.thread, { type: "continue", previous_message_id: previousId });
				strictEqual(continued?.messages.length, 1);
				previousId = `msg_${bodies.length}`;
			}

			advance(260_000);
			await send(true);
			strictEqual(bodies.at(-1)?.thread, undefined, "a keepalive neither consumes nor refreshes the thread");
			advance(40_000);
			const before = bodies.length;
			context.messages.push({ role: "user", content: "after idle", timestamp: 0 });
			const fresh = await send();
			const created = bodies.at(-1);
			strictEqual(bodies.length, before + 1, "the idle request is sent exactly once");
			deepStrictEqual(created?.thread, { type: "create" });
			strictEqual(created?.messages.length, 7);
			ok(created?.system);
			ok(Array.isArray(created?.tools) && created.tools.length === 1);
			strictEqual("betas" in (created ?? {}), false, "SDK-only fields must not leak into the wire body");
			strictEqual(headers.at(-1)?.get("anthropic-beta"), headers.at(-2)?.get("anthropic-beta"));
			ok(!fresh.diagnostics?.some((entry) => entry.type === "anthropic_thread_fallback"));

			// Compare with Pi's own new-thread serialization for exactly the same conversation and session.
			cleanupEngineSessionResources(sessionId);
			const reference = await send();
			deepStrictEqual(created, bodies.at(-1));
			context.messages.push(reference);
			previousId = `msg_${bodies.length}`;
			deepStrictEqual((await ask("continue new thread"))?.thread, {
				type: "continue",
				previous_message_id: previousId,
			});

			monotonic += 300_000;
			wall -= 600_000;
			strictEqual((await ask("wall clock moved backward"))?.thread?.type, "create");
			wall += 300_000;
			strictEqual((await ask("suspend with monotonic clock stopped"))?.thread?.type, "create");

			// Pi's fallback remains available for an unexpectedly early server expiry.
			rejectNext = "expired";
			const fallbackBefore = bodies.length;
			await ask("early expiry");
			strictEqual(bodies.length, fallbackBefore + 2);
			strictEqual(bodies.at(-2)?.thread?.type, "continue");
			strictEqual(bodies.at(-1)?.thread?.type, "create");

			advance(300_000);
			rejectNext = "failed";
			context.messages.push({ role: "user", content: "failed idle create", timestamp: 0 });
			const failed = await streamSimple(model, context, options).result();
			strictEqual(failed.stopReason, "error");
			strictEqual(bodies.at(-1)?.thread?.type, "create");
			context.messages.push(await send());
			strictEqual(bodies.at(-1)?.thread?.type, "create", "a failed replacement cannot revive the old thread");

			advance(300_000);
			rejectNext = "failed";
			const retryBefore = bodies.length;
			context.messages.push({ role: "user", content: "retry idle create", timestamp: 0 });
			const retried = await streamSimple(model, context, { ...options, maxRetries: 1 }).result();
			strictEqual(retried.stopReason, "stop", retried.errorMessage);
			strictEqual(bodies.length, retryBefore + 2);
			deepStrictEqual(bodies.at(-2), bodies.at(-1), "provider retries resend the full new-thread body");
			context.messages.push(retried);

			advance(300_000);
			rejectNext = "strict";
			await ask("strict tool downgrade");
			strictEqual(bodies.at(-2)?.tools?.[0]?.strict, true);
			ok(bodies.at(-1)?.tools?.[0]?.strict !== true);
			advance(300_000);
			await ask("strict downgrade survives idle restart");
			ok(bodies.at(-1)?.tools?.[0]?.strict !== true);

			rejectNext = "unsupported";
			await ask("endpoint refuses threads");
			strictEqual(bodies.at(-1)?.thread, undefined);
			advance(300_000);
			const offBefore = bodies.length;
			await ask("threads stay off");
			strictEqual(bodies.length, offBefore + 1);
			strictEqual(bodies.at(-1)?.thread, undefined);
		}
	});
});

describe("engine utilities", () => {
	test("truncation counts UTF-8 bytes and preserves complete head lines", () => {
		const head = truncateHead("é\n😀\nend", { maxBytes: 7 });
		strictEqual(head.content, "é\n😀");
		strictEqual(head.outputBytes, 7);
		strictEqual(head.truncatedBy, "bytes");
		strictEqual(head.lastLinePartial, false);
		const oversized = truncateHead("😀\nend", { maxBytes: 3 });
		strictEqual(oversized.content, "");
		strictEqual(oversized.firstLineExceedsLimit, true);
		strictEqual(truncateHead("é\n").totalLines, 1);
		strictEqual(truncateHead("").maxBytes, 50 * 1024);
	});

	test("tail truncation never splits a UTF-8 character and replaces unpaired surrogates", () => {
		const tail = truncateTail("prefix😀界", { maxBytes: 6 });
		strictEqual(tail.content, "界");
		strictEqual(tail.outputBytes, 3);
		strictEqual(tail.lastLinePartial, true);
		strictEqual(truncateTail("prefix😀界", { maxBytes: 7 }).content, "😀界");
		strictEqual(truncateTail("prefix\ud800x", { maxBytes: 4 }).content, "�x");
		strictEqual(truncateTail("😀", { maxBytes: 0 }).content, "");
	});

	test("tail truncation keeps partial bytes of an oversized line followed by trailing blank lines (C76)", () => {
		const oversized = `${"a".repeat(200)}\n\n`;
		const tail = truncateTail(oversized, { maxBytes: 50 });
		strictEqual(tail.truncated, true);
		strictEqual(tail.truncatedBy, "bytes");
		strictEqual(tail.lastLinePartial, true);
		strictEqual(tail.outputLines, 2);
		strictEqual(tail.outputBytes, 50);
		strictEqual(tail.content, `${"a".repeat(49)}\n`);
		// Whitespace-only trailing lines also count as blank.
		const withSpaces = `${"b".repeat(200)}\n  \n`;
		const spaced = truncateTail(withSpaces, { maxBytes: 50 });
		strictEqual(spaced.lastLinePartial, true);
		strictEqual(spaced.outputBytes, 50);
		strictEqual(spaced.content, `${"b".repeat(47)}\n  `);
		// Reaching maxLines on a partial tail line must keep truncatedBy as "bytes", not "lines".
		const atMaxLines = truncateTail(oversized, { maxLines: 2, maxBytes: 50 });
		strictEqual(atMaxLines.lastLinePartial, true);
		strictEqual(atMaxLines.outputLines, 2);
		strictEqual(atMaxLines.truncatedBy, "bytes");
		const singleLineAtMax = truncateTail("a".repeat(200), { maxLines: 1, maxBytes: 50 });
		strictEqual(singleLineAtMax.lastLinePartial, true);
		strictEqual(singleLineAtMax.outputLines, 1);
		strictEqual(singleLineAtMax.truncatedBy, "bytes");
	});

	test("truncateLine never splits a UTF-16 surrogate pair at maxChars (C260)", () => {
		const line = `${"a".repeat(9)}😀b`;
		const truncated = truncateLine(line, 10);
		strictEqual(truncated.wasTruncated, true);
		strictEqual(truncated.text, `${"a".repeat(9)}... [truncated]`);
		doesNotMatch(truncated.text, /[\ud800-\udfff]/);
	});

	test("summaries frame their payload and bash replay retains output, exit, cancellation and recovery metadata", () => {
		for (const [prefix, suffix] of [
			[COMPACTION_SUMMARY_PREFIX, COMPACTION_SUMMARY_SUFFIX],
			[BRANCH_SUMMARY_PREFIX, BRANCH_SUMMARY_SUFFIX],
		])
			match(`${prefix}kept${suffix}`, /<summary>\nkept\n?<\/summary>$/u);
		const message = {
			role: "bashExecution" as const,
			command: "printf result",
			output: "result",
			exitCode: 2,
			cancelled: false,
			truncated: true,
			fullOutputPath: "/saved/output",
			timestamp: 0,
		};
		const replay = bashExecutionToText(message);
		match(replay, /`printf result`/u);
		match(replay, /```\nresult\n```/u);
		match(replay, /\bcode 2$/mu);
		match(replay, /truncated/iu);
		match(replay, /\/saved\/output/u);
		for (const exitCode of [2, 7]) {
			const canceled = bashExecutionToText({ ...message, exitCode, output: "", cancelled: true, truncated: false });
			match(canceled, /`printf result`/u);
			match(canceled, /no output/u);
			match(canceled, /cancelled/u);
			doesNotMatch(canceled, /\bcode\s+[+-]?\d+\b|\/saved\/output/u);
		}
	});

	test("prompt arguments retain quoted, positional, slice and raw substitution semantics and Pi 1.0 defaults", () => {
		const raw = "  first\t\"two words\"  'three words' ";
		const args = parseCommandArgs(raw);
		deepStrictEqual(args, ["first", "two words", "three words"]);
		// Pi 1.3.0 (#10867): a quoted empty argument keeps its position, so later arguments do not shift.
		deepStrictEqual(parseCommandArgs('"" one\ntwo'), ["", "one", "two"]);
		deepStrictEqual(parseCommandArgs("a '' c"), ["a", "", "c"]);
		// biome-ignore lint/suspicious/noTemplateCurlyInString: These are prompt placeholders passed to the substitution API.
		strictEqual(substituteArgs("$2|${1:-correctness}", parseCommandArgs('"" src/x.ts')), "src/x.ts|correctness");
		// biome-ignore lint/suspicious/noTemplateCurlyInString: These are prompt placeholders passed to the substitution API.
		strictEqual(substituteArgs("${ARGUMENTS:-d}|$ARGUMENTS", parseCommandArgs('""'), '""'), 'd|""');
		deepStrictEqual(parseCommandArgs('"a\nb" c\nd'), ["a\nb", "c", "d"]);
		strictEqual(
			// biome-ignore lint/suspicious/noTemplateCurlyInString: These are prompt placeholders passed to the substitution API.
			substituteArgs("$1|$2|$4|${@:2:1}|${@:2}|$@|$ARGUMENTS", args),
			"first|two words||two words|two words three words|first two words three words|first two words three words",
		);
		strictEqual(substituteArgs("$1|$ARGUMENTS|$@", args, raw), `first|${raw}|first two words three words`);
		strictEqual(substituteArgs("$ARGUMENTS", args, 'literal $1 $@ "quoted"'), 'literal $1 $@ "quoted"');
		// biome-ignore lint/suspicious/noTemplateCurlyInString: These are prompt placeholders passed to the substitution API.
		strictEqual(substituteArgs("${1:-7}|${@:-all}|${ARGUMENTS:-none}", [], ""), "7|all|none");
		// PanCode's default form inserts the raw payload exactly when parsed arguments exist and falls back when only whitespace was typed.
		// biome-ignore lint/suspicious/noTemplateCurlyInString: These are prompt placeholders passed to the substitution API.
		strictEqual(substituteArgs("${ARGUMENTS:-d}", args, raw), raw);
		// biome-ignore lint/suspicious/noTemplateCurlyInString: These are prompt placeholders passed to the substitution API.
		strictEqual(substituteArgs("${ARGUMENTS:-d}", parseCommandArgs(" \t "), " \t "), "d");
		// biome-ignore lint/suspicious/noTemplateCurlyInString: These are prompt placeholders passed to the substitution API.
		strictEqual(substituteArgs("$1|${@:1:1}", ["$@", "b"]), "$@|$@");
	});

	test("parseCommandArgs preserves mid-word apostrophes, unclosed quotes, and escaped quotes (C250)", () => {
		deepStrictEqual(parseCommandArgs("why doesn't the user's cache work"), [
			"why",
			"doesn't",
			"the",
			"user's",
			"cache",
			"work",
		]);
		deepStrictEqual(parseCommandArgs("'tis the season"), ["'tis", "the", "season"]);
		deepStrictEqual(parseCommandArgs('say "quoted \\"text\\""'), ["say", 'quoted "text"']);
		deepStrictEqual(parseCommandArgs("say 'it\\'s fine'"), ["say", "it's fine"]);
		deepStrictEqual(parseCommandArgs('"C:\\dir\\file"'), ["C:\\dir\\file"]);
		deepStrictEqual(parseCommandArgs('"staging depth=full \\\\" "a\\\\\\"b\\\\"'), ["staging depth=full \\", 'a\\"b\\']);
		deepStrictEqual(parseCommandArgs("'\\\\server\\share'"), ["\\\\server\\share"]);
		deepStrictEqual(parseCommandArgs('unclosed "trailing'), ["unclosed", '"trailing']);
		deepStrictEqual(parseCommandArgs("say '"), ["say", "'"]);
		deepStrictEqual(parseCommandArgs('"'), ['"']);
	});

	function readProcessGroupId(pid: number): number {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return Number(fields[2]);
	}

	async function withWaylandClipboardStub(
		run: (ctx: { seenFile: string }) => Promise<void>,
		extraEnv: Record<string, string | undefined> = {},
	): Promise<void> {
		const dir = mkdtempSync(path.join(tmpdir(), "pancode-clipboard-"));
		const seenFile = path.join(dir, "seen.json");
		const wlCopy = path.join(dir, "wl-copy");
		writeFileSync(
			wlCopy,
			`#!/bin/sh\n${JSON.stringify(process.execPath)} -e 'const fs = require("fs"); const stat = fs.readFileSync("/proc/self/stat", "utf8"); const pgrp = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]); const input = fs.readFileSync(0, "utf8"); fs.writeFileSync(process.argv[1], JSON.stringify({ args: process.argv.slice(2), pgrp, input }));' ${JSON.stringify(seenFile)} "$@"\n`,
		);
		chmodSync(wlCopy, 0o755);
		// On WSL, clip.exe and powershell.exe precede wl-copy; stub them to fail so wl-copy is exercised and the host clipboard is untouched.
		for (const wslTool of ["clip.exe", "powershell.exe"]) {
			const stub = path.join(dir, wslTool);
			writeFileSync(stub, "#!/bin/sh\nexit 1\n");
			chmodSync(stub, 0o755);
		}
		const saved: Record<string, string | undefined> = {};
		const nextEnv: Record<string, string | undefined> = {
			PATH: dir,
			WAYLAND_DISPLAY: "wayland-test",
			DISPLAY: undefined,
			SSH_CONNECTION: undefined,
			SSH_CLIENT: undefined,
			SSH_TTY: undefined,
			PANCODE_CLIPBOARD_OSC52: undefined,
			...extraEnv,
		};
		for (const [key, value] of Object.entries(nextEnv)) {
			saved[key] = process.env[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		try {
			await run({ seenFile });
		} finally {
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(dir, { recursive: true, force: true });
		}
	}

	test("Wayland wl-copy passes --type text/plain so snippets are not MIME-sniffed", {
		skip: process.platform !== "linux",
	}, async () => {
		await withWaylandClipboardStub(async ({ seenFile }) => {
			const osc52: string[] = [];
			const result = await copyToSystemClipboard("<div>plain copy</div>", (seq) => osc52.push(seq));
			strictEqual(result, true);
			strictEqual(osc52.length, 0);
			const seen = JSON.parse(readFileSync(seenFile, "utf8")) as { args: string[]; input: string };
			deepStrictEqual(seen.args, ["--type", "text/plain"]);
			strictEqual(seen.input, "<div>plain copy</div>");
		});
	});

	test("clipboard helpers run in their own process group so Ctrl+Z does not suspend them", {
		skip: process.platform !== "linux",
	}, async () => {
		await withWaylandClipboardStub(async ({ seenFile }) => {
			const result = await copyToSystemClipboard("detached copy", () => {});
			strictEqual(result, true);
			const seen = JSON.parse(readFileSync(seenFile, "utf8")) as { pgrp: number };
			notStrictEqual(seen.pgrp, readProcessGroupId(process.pid));
		});
	});

	test("PANCODE_CLIPBOARD_OSC52=1 emits OSC 52 after a successful local clipboard write", {
		skip: process.platform !== "linux",
	}, async () => {
		await withWaylandClipboardStub(
			async ({ seenFile }) => {
				const osc52: string[] = [];
				const result = await copyToSystemClipboard("remote mux copy", (seq) => osc52.push(seq));
				strictEqual(result, true);
				const seen = JSON.parse(readFileSync(seenFile, "utf8")) as { input: string };
				strictEqual(seen.input, "remote mux copy");
				deepStrictEqual(osc52, [`\x1b]52;c;${Buffer.from("remote mux copy").toString("base64")}\x07`]);
			},
			{ PANCODE_CLIPBOARD_OSC52: "1" },
		);
	});

	test("PANCODE_CLIPBOARD_OSC52=1 reports terminal OSC 52 status when a stale local tool fails", {
		skip: process.platform !== "linux",
	}, async () => {
		await withWaylandClipboardStub(
			async ({ seenFile }) => {
				const wlCopy = path.join(path.dirname(seenFile), "wl-copy");
				writeFileSync(wlCopy, "#!/bin/sh\nexit 1\n");
				chmodSync(wlCopy, 0o755);
				const osc52: string[] = [];
				const result = await copyToSystemClipboard("reattached tmux copy", (seq) => osc52.push(seq));
				strictEqual(result, "Sent to terminal clipboard (OSC 52)");
				deepStrictEqual(osc52, [`\x1b]52;c;${Buffer.from("reattached tmux copy").toString("base64")}\x07`]);
			},
			{ PANCODE_CLIPBOARD_OSC52: "1" },
		);
	});
});

describe("prefix stagger", () => {
	const liveTimeouts = (): number => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
	const clock = { now: () => 1_000, monotonicNow: () => 7 };

	function fakeWorker(): { worker: SpawnedWorker; finish: () => void } {
		let finish!: (result: SpawnedWorkerResult) => void;
		const promise = new Promise<SpawnedWorkerResult>((resolve) => {
			finish = resolve;
		});
		const worker: SpawnedWorker = {
			pid: 42,
			promise,
			heartbeatAt: { current: 5, monotonic: 3 },
			events: (async function* () {
				yield { type: "message_start" };
				await promise;
			})(),
			abort() {
				finish({ exitCode: null, signal: "SIGTERM" });
			},
		};
		return { worker, finish: () => finish({ exitCode: 0, signal: null }) };
	}

	/** Admits a batch the way dispatchBatch does: every handle returns at admission, followers start after the hold. */
	function admitBatch(groups: Map<string, DispatchPrefixGroup>, runIds: ReadonlyArray<string>, starts: string[]) {
		return runIds.map((runId) => {
			const claim = claimSharedPrefix(groups, "shared", runId);
			const spawn = (): SpawnedWorker => {
				starts.push(runId);
				return fakeWorker().worker;
			};
			if (claim?.role !== "follower") return { runId, worker: spawn() };
			const group = claim.group;
			return {
				runId,
				worker: startAfterPrefixHold(
					async (signal) => {
						await waitForPrefixLeader(group, { signal });
					},
					spawn,
					clock,
				),
			};
		});
	}

	test("a batch with a slow leader returns every handle while the shared-prefix hold is still active", async () => {
		const before = liveTimeouts();
		const groups = new Map<string, DispatchPrefixGroup>();
		const starts: string[] = [];
		const handles = admitBatch(groups, ["lead", "follow-1", "follow-2"], starts);
		strictEqual(handles.length, 3);
		const group = groups.get("shared");
		ok(group);
		strictEqual(group.isReleased(), false);
		await new Promise((resolve) => setImmediate(resolve));
		// Only the leader started; the followers' handles exist and read as live while they hold.
		strictEqual(starts.join(","), "lead");
		strictEqual(handles[1]?.worker.pid, null);
		strictEqual(handles[1]?.worker.heartbeatAt.monotonic, 7);
		strictEqual(handles[1]?.worker.send?.({}), false);
		group.release();
		await new Promise((resolve) => setImmediate(resolve));
		strictEqual(starts.join(","), "lead,follow-1,follow-2");
		strictEqual(handles[1]?.worker.pid, 42);
		const first = await handles[1]?.worker.events.next();
		strictEqual((first?.value as { type?: string } | undefined)?.type, "message_start");
		for (const handle of handles) handle.worker.abort();
		strictEqual(liveTimeouts(), before);
	});

	test("abort during the hold ends the follower cleanly without starting its worker", async () => {
		const groups = new Map<string, DispatchPrefixGroup>();
		const starts: string[] = [];
		const [, follower] = admitBatch(groups, ["lead", "follow"], starts);
		ok(follower);
		follower.worker.abort();
		const result = await follower.worker.promise;
		strictEqual(result.exitCode, null);
		strictEqual(result.signal, "SIGTERM");
		strictEqual((await follower.worker.events.next()).done, true);
		strictEqual(starts.join(","), "lead");
		// The group is still held for others until the batch releases it, which clears the cap timer.
		strictEqual(groups.get("shared")?.isReleased(), false);
		groups.get("shared")?.release();
		await new Promise((resolve) => setImmediate(resolve));
		strictEqual(starts.join(","), "lead");
	});

	test("each live worker of a head takes its own cache lane and a finished one frees it (FL-17)", () => {
		// Workers started one after another all take lane 0, which is what lets each read the head the last one wrote.
		for (let run = 0; run < 3; run += 1) {
			const claim = claimCacheLane("head");
			strictEqual(claim.lane, 0);
			claim.release();
		}
		const live = [claimCacheLane("head"), claimCacheLane("head"), claimCacheLane("head")];
		deepStrictEqual(
			live.map((claim) => claim.lane),
			[0, 1, 2],
		);
		strictEqual(claimCacheLane("other head").lane, 0);
		// The lowest freed lane is taken first, and a second release never frees the worker that took it.
		live[1]?.release();
		strictEqual(claimCacheLane("head").lane, 1);
		live[1]?.release();
		strictEqual(claimCacheLane("head").lane, 3);
	});

	test("the hold's cap timer keeps the process alive until the group releases", () => {
		const before = liveTimeouts();
		const groups = new Map<string, DispatchPrefixGroup>();
		const lead = claimSharedPrefix(groups, "shared", "lead");
		ok(lead);
		// A hold whose cap could not fire would strand its followers if nothing else kept the loop alive.
		strictEqual(liveTimeouts(), before + 1);
		lead.group.release();
		strictEqual(liveTimeouts(), before);
	});

	test("the cap releases a follower whose leader never streams", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const groups = new Map<string, DispatchPrefixGroup>();
		const lead = claimSharedPrefix(groups, "shared", "lead");
		const follow = claimSharedPrefix(groups, "shared", "follow");
		ok(lead);
		strictEqual(follow?.role, "follower");
		let now = 100;
		const held = waitForPrefixLeader(lead.group, { now: () => now });
		t.mock.timers.tick(PREFIX_HOLD_CAP_MS - 1);
		await new Promise((resolve) => setImmediate(resolve));
		strictEqual(lead.group.isReleased(), false);
		now = 100 + PREFIX_HOLD_CAP_MS;
		t.mock.timers.tick(1);
		deepStrictEqual(await held, { role: "follower", leaderRunId: "lead", heldMs: PREFIX_HOLD_CAP_MS });
		strictEqual(lead.group.isReleased(), true);
		strictEqual(claimSharedPrefix(groups, "shared", "late"), null);
	});

	test("a held follower's run row names a live process, then its worker's pid once it starts", async () => {
		await isolateDispatchState();
		const spawned: Array<{ worker: SpawnedWorker; finish: () => void }> = [];
		let followerStarted!: () => void;
		const followerSpawned = new Promise<void>((resolve) => {
			followerStarted = resolve;
		});
		const settings = structuredClone(DEFAULT_SETTINGS);
		// The fake workers end without a result; a retry would start workers nothing finishes.
		settings.fleet.retry.maxRetries = 0;
		const context = dispatchStubContext({ settings });
		const started: Array<{ pid: number | null; processCommand?: string | undefined }> = [];
		context.bus.subscribe("run.started", (payload) => {
			started.push({ pid: payload.pid, processCommand: payload.processCommand });
		});
		const bundle = makeDispatchBundle(context, {
			spawnWorker: () => {
				const next = fakeWorker();
				spawned.push(next);
				if (spawned.length === 2) followerStarted();
				const pid = 4_000 + spawned.length;
				return { ...next.worker, pid, processCommand: JSON.stringify(["worker", String(pid)]) };
			},
		});
		await bundle.extension.start();
		try {
			const request = {
				agentId: "scout",
				executionRole: "explorer" as const,
				task: "Inspect the fixture.",
				requestOrigin: "internal" as const,
				...forkedContext(),
			};
			const batch = await bundle.contract.dispatchBatch([request, request]);
			strictEqual(spawned.length, 1, "the follower is held behind its leader");
			const rows = bundle.contract.listRuns();
			strictEqual(rows.length, 2);
			// Recovery in a second PanCode settles a row whose pid is not alive, so a held row is vouched for by this process.
			for (const row of rows) strictEqual(typeof row.pid, "number", `${row.id} has no live pid while held`);
			// run.started means the child process is live, so a held follower has not started yet.
			deepStrictEqual(started, [{ pid: 4_001, processCommand: '["worker","4001"]' }]);
			// The leader exits, which releases the hold and starts the follower.
			spawned[0]?.finish();
			await followerSpawned;
			const followerPid = rows.map((row) => bundle.contract.getRun(row.id)?.pid).find((pid) => pid === 4_002);
			strictEqual(followerPid, 4_002);
			deepStrictEqual(started[1], { pid: 4_002, processCommand: '["worker","4002"]' });
			strictEqual(started.length, 2);
			spawned[1]?.finish();
			await batch.finalPromise.catch(() => undefined);
		} finally {
			for (const worker of spawned) worker.finish();
			await bundle.extension.stop?.();
			restoreDispatchState();
		}
	});

	test("a held follower receives the board posts made during its hold once its worker starts", async () => {
		await isolateDispatchState();
		const spawned: Array<{ worker: SpawnedWorker; finish: () => void; sent: unknown[] }> = [];
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.fleet.retry.maxRetries = 0;
		const context = dispatchStubContext({ settings });
		// The start hook joins the board, then publishes run.started.
		let starts = 0;
		let followerStarted!: () => void;
		const followerLive = new Promise<void>((resolve) => {
			followerStarted = resolve;
		});
		context.bus.subscribe("run.started", () => {
			starts += 1;
			if (starts === 2) followerStarted();
		});
		const bundle = makeDispatchBundle(context, {
			spawnWorker: () => {
				const next = { ...fakeWorker(), sent: [] as unknown[] };
				spawned.push(next);
				// A pager stand-in: attach and each wake pull everything past its cursor, as the real one does under credit.
				let source: LedgerPageSource | null = null;
				let cursor = 0;
				const pump = (): void => {
					if (source === null) return;
					const page = source(cursor);
					cursor = page.head;
					if (page.entries.length > 0) next.sent.push(page.entries);
				};
				const link: WorkerLedgerLink = {
					attach: (bound) => {
						if (source !== null) return;
						source = bound;
						pump();
					},
					wake: () => {
						pump();
						return true;
					},
					ack: () => undefined,
				};
				return {
					...next.worker,
					pid: 5_000 + spawned.length,
					send: () => true,
					ledger: () => link,
				};
			},
		});
		await bundle.extension.start();
		try {
			const ledgerId = "ledger-board-batch";
			const peers = await openPeerCollective({
				ledger: ledgerId,
				origin: "test",
				tasks: [
					{ title: "first", brief: "Inspect the fixture." },
					{ title: "second", brief: "Inspect the fixture." },
				],
			});
			const shared = forkedContext();
			const request = (task: string) => ({
				agentId: "scout",
				executionRole: "explorer" as const,
				task: "Inspect the fixture.",
				requestOrigin: "internal" as const,
				...shared,
				ledger: { id: ledgerId, collective: peers.collective, task },
			});
			const batch = await bundle.contract.dispatchBatch(peers.tasks.map(request));
			// The board rides after the prompt the members share, so the second member holds behind the first.
			strictEqual(spawned.length, 1, "the follower is held behind its leader");
			const posted = (await hostLedger(ledgerId)).propose(
				{ principal: "main" },
				{ collective: peers.collective, body: { kind: "message", text: "posted during the hold" } },
			);
			ok(posted.ok);
			spawned[0]?.finish();
			await followerLive;
			const delivered = JSON.stringify(spawned[1]?.sent ?? []);
			ok(delivered.includes("posted during the hold"), `the held follower never received the board: ${delivered}`);
			spawned[1]?.finish();
			await batch.finalPromise.catch(() => undefined);
		} finally {
			for (const worker of spawned) worker.finish();
			await bundle.extension.stop?.();
			restoreDispatchState();
		}
	});
});

describe("proxy env bypass", () => {
	let proxyHits = 0;

	function listen(body: string, host: string): Promise<Server> {
		const server = createServer((_req, res) => {
			if (body === "proxied") proxyHits++;
			res.end(body);
		});
		// HTTPS tunnels with CONNECT; plain HTTP is forwarded. The stub counts a CONNECT and refuses it.
		server.on("connect", (_req, socket) => {
			proxyHits++;
			socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
		});
		return new Promise((resolve) => server.listen(0, host, () => resolve(server)));
	}

	test("NO_PROXY CIDR ranges and IP wildcards send matching IP hosts direct and others through the proxy", async (t) => {
		const original = getGlobalDispatcher();
		const proxy = await listen("proxied", "127.0.0.1");
		const target = await listen("direct", "127.0.0.2");
		t.after(() => {
			setGlobalDispatcher(original);
			proxy.close();
			target.close();
		});
		const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
		const url = `http://127.0.0.2:${(target.address() as AddressInfo).port}/`;
		const written: string[] = [];
		t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
			written.push(String(chunk));
			return true;
		});

		await installProxyFromEnv({ http_proxy: proxyUrl, no_proxy: "127.0.0.0/8,corp.example" });
		strictEqual(await (await fetch(url)).text(), "direct");
		strictEqual(proxyForUrl(url), null);
		strictEqual(proxyForUrl("http://10.1.2.3/"), proxyUrl);
		ok((proxyEnvSummary() ?? "").includes("127.0.0.0/8"));

		await installProxyFromEnv({ http_proxy: proxyUrl, no_proxy: "127.0.0.*" });
		strictEqual(await (await fetch(url)).text(), "direct");

		await installProxyFromEnv({ http_proxy: proxyUrl, no_proxy: "10.0.0.0/8,192.168.*" });
		const before = proxyHits;
		const via = await fetch(url).then(
			(res) => res.text(),
			() => "refused",
		);
		ok(via === "proxied" || via === "refused", via);
		ok(proxyHits > before);
		strictEqual(proxyForUrl("http://10.1.2.3/"), null);
		strictEqual(proxyForUrl("http://192.168.1.5/"), null);
		strictEqual(proxyForUrl("http://192.169.1.5/"), proxyUrl);
		strictEqual(proxyForUrl("http://[fd00::1]/"), proxyUrl);

		await installProxyFromEnv({ http_proxy: proxyUrl, no_proxy: "fd00::/8" });
		strictEqual(proxyForUrl("http://[fd00::1]/"), null);
		t.mock.restoreAll();
		strictEqual(written.join("").includes("not honoured"), false);
	});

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
			await relayStream(anthropic.model, undefined, anthropic.invoke, [anthropicResponseStage(anthropic.model)]).result(),
			await relayStream(responses.model, undefined, responses.invoke, [modelIdStage(responses.model)]).result(),
			await relayStream(codex.model, undefined, codex.invoke, [transportStage(codex.model)]).result(),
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

describe("responses pinned round tools", () => {
	const tool = (name: string) => ({
		name,
		description: `Fixture ${name}`,
		parameters: Type.Object({ path: Type.String() }),
	});
	const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 };
	const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

	function context(model: EngineModel) {
		return {
			systemPrompt: "Pinned round protocol.",
			tools: [tool("read"), tool("write"), tool("extension_desk__next_step")],
			messages: [
				{ role: "user" as const, content: "inspect", timestamp: 1 },
				{
					role: "assistant" as const,
					api: model.api,
					provider: model.provider,
					model: model.id,
					stopReason: "toolUse" as const,
					timestamp: 2,
					usage: { ...usage, cost: zeroCost },
					content: [{ type: "toolCall" as const, id: "call_1", name: "read", arguments: { path: "a" } }],
				},
				{
					role: "toolResult" as const,
					toolCallId: "call_1",
					toolName: "read",
					content: [{ type: "text" as const, text: "ok" }],
					isError: false,
					timestamp: 3,
				},
			],
		};
	}

	/** The body Pi's own serializer builds for one round; the payload hook throws before any network I/O. */
	async function wire(model: EngineModel, rounds: ToolRound[], apiKey: string, connectionId?: string) {
		const controlled = applyToolRounds(
			model,
			context(model),
			{ apiKey, sessionId: "pinned-fixture" },
			rounds,
			connectionId,
		);
		let body: Record<string, unknown> = {};
		await engineStreamSimple(model, controlled.context, {
			...controlled.options,
			onPayload: async (payload, current) => {
				body = structuredClone((await controlled.options?.onPayload?.(payload, current)) ?? payload) as Record<
					string,
					unknown
				>;
				throw new Error("captured before network I/O");
			},
		}).result();
		return { body, record: controlled.toolRounds?.[0] };
	}

	/**
	 * Everything a prefix cache reads, serialized: the instructions, any top-level tools and the input, whose head item
	 * carries the tool declarations on models that take additional_tools.
	 */
	const prefix = (body: Record<string, unknown>) =>
		JSON.stringify({ instructions: body.instructions, tools: body.tools, input: body.input });

	const catalog = (provider: string, id: string): EngineModel => {
		const model = engineModels.getModel(provider as never, id) as EngineModel | undefined;
		ok(model, `${provider}/${id} must exist in the Pi catalog`);
		return model;
	};
	const account = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } }));
	const routes = [
		{ label: "codex", model: catalog("openai-codex", "gpt-6-luna"), apiKey: `e30.${account.toString("base64url")}.sig` },
		{ label: "responses", model: catalog("openai", "gpt-5.6-luna"), apiKey: "fixture" },
	];
	const pinned: ToolRound = { kind: "required", toolName: "extension_desk__next_step" };

	for (const { label, model, apiKey } of routes) {
		test(`${label}: a pinned round sends the unpinned round's tool list byte for byte with a named choice`, async (t) => {
			const env = await isolatePancodeEnv("pancode-pinned-round-");
			t.after(() => env.restore());
			const plain = await wire(model, [], apiKey);
			const pin = await wire(model, [pinned], apiKey);
			ok(prefix(plain.body).includes("extension_desk__next_step"), "the fixture tool list reaches the body");
			strictEqual(prefix(pin.body), prefix(plain.body));
			deepStrictEqual(pin.body.tool_choice, { type: "function", name: "extension_desk__next_step" });
			deepStrictEqual(pin.record, {
				kind: "required",
				toolName: "extension_desk__next_step",
				choice: { type: "function", name: "extension_desk__next_step" },
				attempt: 0,
			});
			// A terminal handoff also keeps the list; only its single-call flag differs.
			const handoff = await wire(model, [{ ...pinned, handoff: true }], apiKey);
			strictEqual(prefix(handoff.body), prefix(plain.body));
			strictEqual(handoff.body.parallel_tool_calls, false);
		});
	}

	test("codex: a rejected named choice falls back to auto over the same full tool list", async (t) => {
		const env = await isolatePancodeEnv("pancode-pinned-reject-");
		t.after(() => env.restore());
		const codex = routes[0];
		ok(codex);
		const { model, apiKey } = codex;
		const connectionId = "pinned-reject";
		const sent: unknown[] = [];
		const reply = (stopReason: "stop" | "error", errorMessage?: string) => ({
			role: "assistant" as const,
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: { ...usage, cost: zeroCost },
			stopReason,
			...(errorMessage === undefined ? {} : { errorMessage }),
			timestamp: 4,
		});
		const rejection = "400 Tool choice 'function' must be specified with 'tools' parameter.";
		const controlled = applyToolRounds(model, context(model), { apiKey }, [pinned], connectionId);
		const result = await streamToolRound(
			model,
			controlled,
			(request) => {
				sent.push(request.options?.toolChoice);
				const events = createAssistantMessageEventStream();
				const message = sent.length === 1 ? reply("error", rejection) : reply("stop");
				events.push(
					message.stopReason === "error"
						? { type: "error", reason: "error", error: message }
						: { type: "done", reason: "stop", message },
				);
				events.end(message);
				return events;
			},
			connectionId,
		).result();
		strictEqual(result.stopReason, "stop");
		deepStrictEqual(sent, [{ type: "function", name: "extension_desk__next_step" }, "auto"]);
		// The rejection is remembered, so the next pinned round starts on auto and still keeps every tool.
		const plain = await wire(model, [], apiKey, connectionId);
		const after = await wire(model, [pinned], apiKey, connectionId);
		strictEqual(after.body.tool_choice, "auto");
		strictEqual(prefix(after.body), prefix(plain.body));
		deepStrictEqual([after.record?.choice, after.record?.downgradeReason], ["auto", rejection]);
	});

	test("completions: a terminal handoff names its tool over the full list and narrows only after a rejection", async (t) => {
		const env = await isolatePancodeEnv("pancode-completions-handoff-");
		t.after(() => env.restore());
		const model = catalog("openrouter", "google/gemini-2.5-flash-lite");
		const connectionId = "completions-handoff";
		const handoff: ToolRound = { ...pinned, handoff: true };
		const named = { type: "function", function: { name: "extension_desk__next_step" } };
		const plain = await wire(model, [], "fixture", connectionId);
		const first = await wire(model, [handoff], "fixture", connectionId);
		strictEqual(JSON.stringify(first.body.tools), JSON.stringify(plain.body.tools));
		deepStrictEqual(first.body.tool_choice, named);
		strictEqual(first.body.parallel_tool_calls, false);
		const sent: unknown[] = [];
		const rejection = "400 Invalid tool_choice type: 'object'. Supported string values: none, auto, required";
		const controlled = applyToolRounds(model, context(model), { apiKey: "fixture" }, [handoff], connectionId);
		const result = await streamToolRound(
			model,
			controlled,
			(request) => {
				sent.push([request.options?.toolChoice, request.context.tools?.map((entry) => entry.name)]);
				const events = createAssistantMessageEventStream();
				const message = {
					role: "assistant" as const,
					content: [],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: { ...usage, cost: zeroCost },
					stopReason: sent.length === 1 ? ("error" as const) : ("stop" as const),
					...(sent.length === 1 ? { errorMessage: rejection } : {}),
					timestamp: 4,
				};
				events.push(
					message.stopReason === "error"
						? { type: "error", reason: "error", error: message }
						: { type: "done", reason: "stop", message },
				);
				events.end(message);
				return events;
			},
			connectionId,
		).result();
		strictEqual(result.stopReason, "stop");
		deepStrictEqual(sent, [
			[named, ["read", "write", "extension_desk__next_step"]],
			["required", ["extension_desk__next_step"]],
		]);
		// The rejection is remembered: later handoffs on the route narrow from the start, as before row 158.
		const after = await wire(model, [handoff], "fixture", connectionId);
		deepStrictEqual(
			(after.body.tools as Array<{ function: { name: string } }>).map((entry) => entry.function.name),
			["extension_desk__next_step"],
		);
		strictEqual(after.body.tool_choice, "required");
		deepStrictEqual([after.record?.choice, after.record?.downgradeReason], ["required", rejection]);
		// The unattended finish round's reminder names its tool, so its fallback keeps the list the earlier rounds cached.
		const announced = await wire(model, [{ ...pinned, announced: true }], "fixture", connectionId);
		strictEqual(JSON.stringify(announced.body.tools), JSON.stringify(plain.body.tools));
		strictEqual(announced.body.tool_choice, "required");
		// Only the finish round after a reply that called no tool is announced; a round answered with another tool
		// narrows the next, so a model that ignores the reminder runs one stray round at most.
		const finishRound = (call: boolean) =>
			attemptToolRounds(false, { kind: "required", toolName: "finish" }, true, [
				{
					role: "assistant",
					content: [call ? { type: "toolCall", name: "bash" } : { type: "text", text: "Done." }],
				} as never,
			])[1];
		deepStrictEqual(finishRound(false), { kind: "required", toolName: "finish", announced: true });
		deepStrictEqual(finishRound(true), { kind: "required", toolName: "finish" });
		// The mark is kept in the state root, so a fresh process on the same target, endpoint and model narrows at once.
		ok(readFileSync(join(env.dir, "state", "tool-choice-routes.json"), "utf8").includes("Invalid tool_choice"));
		const script = `
		const { applyToolRounds } = await import(${JSON.stringify(new URL("../../src/engine/provider-payload.ts", import.meta.url).href)});
		const { engineModels } = await import(${JSON.stringify(new URL("../../src/engine/models.ts", import.meta.url).href)});
		const model = engineModels.getModel("openrouter", "google/gemini-2.5-flash-lite");
		const context = { messages: [], tools: ["read", "extension_desk__next_step"].map((name) => ({ name, description: name, parameters: {} })) };
		const controlled = applyToolRounds(model, context, {}, [${JSON.stringify(handoff)}], ${JSON.stringify(connectionId)});
		process.stdout.write(JSON.stringify([controlled.options?.toolChoice, controlled.context.tools.map((entry) => entry.name), controlled.toolRounds[0].downgradeReason, controlled.fallback === undefined]));
	`;
		const { stdout } = await promisify(execFile)(
			process.execPath,
			["--import", "tsx", "--input-type=module", "-e", script],
			{
				env: process.env,
			},
		);
		deepStrictEqual(JSON.parse(stdout), ["required", ["extension_desk__next_step"], rejection, true]);
	});

	test("completions: a pinned round refused in both the object and the required form still answers on auto", async (t) => {
		const env = await isolatePancodeEnv("pancode-completions-double-refusal-");
		t.after(() => env.restore());
		const model = catalog("openrouter", "google/gemini-2.5-flash-lite");
		const connectionId = "completions-double-refusal";
		const refusals = [
			"400 Invalid tool_choice type: 'object'. Supported string values: none, auto",
			"400 Invalid tool_choice 'required'. Supported string values: none, auto",
		];
		const sent: unknown[] = [];
		const controlled = applyToolRounds(model, context(model), { apiKey: "fixture" }, [pinned], connectionId);
		const result = await streamToolRound(
			model,
			controlled,
			(request) => {
				sent.push(request.options?.toolChoice);
				const refusal = refusals[sent.length - 1];
				const events = createAssistantMessageEventStream();
				const message = {
					role: "assistant" as const,
					content: [],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: { ...usage, cost: zeroCost },
					stopReason: refusal === undefined ? ("stop" as const) : ("error" as const),
					...(refusal === undefined ? {} : { errorMessage: refusal }),
					timestamp: 4,
				};
				events.push({ type: "start", partial: { ...message, stopReason: "stop" as const } });
				events.push(
					message.stopReason === "error"
						? { type: "error", reason: "error", error: message }
						: { type: "done", reason: "stop", message },
				);
				events.end(message);
				return events;
			},
			connectionId,
		).result();
		strictEqual(result.stopReason, "stop");
		deepStrictEqual(sent, [{ type: "function", function: { name: "extension_desk__next_step" } }, "required", "auto"]);
		deepStrictEqual(
			(result as { toolRounds?: Array<{ choice: unknown; attempt: number }> }).toolRounds?.map((round) => [
				round.choice,
				round.attempt,
			]),
			[
				[{ type: "function", function: { name: "extension_desk__next_step" } }, 0],
				["required", 1],
				["auto", 1],
			],
		);
		// Both refusals are remembered, so the next pinned round on the route asks with auto at once.
		const after = await wire(model, [pinned], "fixture", connectionId);
		strictEqual(after.body.tool_choice, "auto");
	});
});
