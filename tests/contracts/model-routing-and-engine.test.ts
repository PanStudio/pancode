// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, doesNotMatch, match, notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import type { PancodeSettings } from "../../src/core/config.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import type { ModelRunInfo } from "../../src/core/model-tier.js";
import { defaultModelTier, runtimeModelInfo, snapshotModelInfo } from "../../src/core/model-tier.js";
import type { PresetBody } from "../../src/core/presets.js";
import { AGENT_SLOTS } from "../../src/core/presets.js";
import { installProxyFromEnv, proxyEnvSummary, proxyForUrl } from "../../src/core/proxy-env.js";
import type { SettingsRuntimeFacts } from "../../src/core/settings-controls.js";
import { applyControlValue } from "../../src/core/settings-controls.js";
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
import type {
	CrossSubscriptionProposal,
	PanCodeRoleId,
	RoleAssignment,
	SettingsLeafChange,
	SubscriptionConnectionInput,
	SubscriptionRoleMap,
	SubscriptionVendor,
} from "../../src/domains/providers/model-role-map.js";
import {
	buildRoleMapSettingsDiff,
	classifyModelId,
	listTierModels,
	PANCODE_ROLE_DEFINITIONS,
	resolveSubscriptionRoleMap,
	SUBSCRIPTION_MODEL_INDEX,
	SUBSCRIPTION_MODEL_INDEX_DATE,
	SUBSCRIPTION_VENDORS,
	subscriptionVendorForRuntime,
} from "../../src/domains/providers/model-role-map.js";
import { resolveRuntimeConnection, runtimeConnectionSnapshot } from "../../src/domains/providers/runtime-resolution.js";
import openAICompatRuntime from "../../src/domains/providers/runtimes/protocol/openai-compat.js";
import { cleanupEngineSessionResources, streamSimple } from "../../src/engine/ai.js";
import { engineStreamSimple } from "../../src/engine/api-registry.js";
import { observeAnthropicResponse } from "../../src/engine/apis/anthropic-response.js";
import { withProxyConnectionNote } from "../../src/engine/apis/proxy-connection-error.js";
import { observeResponsesModelId } from "../../src/engine/apis/responses-model-id.js";
import { observeResponsesTransport } from "../../src/engine/apis/responses-transport.js";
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

describe("model role map", () => {
	const RUNTIME_FACTS: SettingsRuntimeFacts = {
		localNative: () => false,
		workerOnly: (runtimeId) => ["claude-code", "claude-sdk", "codex-cli", "opencode-cli", "pi-cli"].includes(runtimeId),
	};

	function seat(
		connectionId: string,
		vendor: SubscriptionVendor,
		extra: Partial<Omit<SubscriptionConnectionInput, "connectionId" | "vendor">> = {},
	): SubscriptionConnectionInput {
		return { connectionId, vendor, ...extra };
	}

	const CLAUDE_MAX = seat("claude-max", "claude", { runtimeId: "anthropic-max", tier: "max-5x" });
	const CODEX_PLUS = seat("codex-plus", "codex", { runtimeId: "openai-codex", tier: "plus" });
	const COPILOT_FREE = seat("copilot-free", "copilot", { runtimeId: "copilot-sdk", tier: "free" });

	function settingsWithConnections(connections: PancodeSettings["connections"]): PancodeSettings {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.connections = connections;
		return settings;
	}

	function applyAndValidate(current: PancodeSettings, changes: ReadonlyArray<SettingsLeafChange>): PancodeSettings {
		const applied = structuredClone(current);
		for (const change of changes) applyControlValue(applied, change.path, change.value, RUNTIME_FACTS);
		deepStrictEqual(validateSettings(JSON.parse(JSON.stringify(applied))).issues, []);
		return applied;
	}

	function expectExactModels(plan: SubscriptionRoleMap, expected: Readonly<Record<PanCodeRoleId, string>>): void {
		for (const roleDef of PANCODE_ROLE_DEFINITIONS) {
			const assignment = plan.roles[roleDef.id];
			strictEqual(assignment.resolution, "exact", `${roleDef.id} should resolve exact`);
			strictEqual(assignment.assigned.modelId, expected[roleDef.id], `${roleDef.id} model`);
		}
	}

	function expectProposal(
		assignment: RoleAssignment,
		connectionId: string,
		modelId?: string,
		matchKind?: CrossSubscriptionProposal["matchKind"],
	): void {
		strictEqual(assignment.resolution, "cross-subscription-proposal");
		strictEqual(assignment.assigned, null);
		strictEqual(assignment.proposal.connectionId, connectionId);
		if (modelId !== undefined) strictEqual(assignment.proposal.modelId, modelId);
		if (matchKind !== undefined) strictEqual(assignment.proposal.matchKind, matchKind);
	}

	describe("subscription model index and classification", () => {
		it("ships dated vendor tables with source URLs, CLI discovery notes, and all 16 built-in agents", () => {
			ok(/^\d{4}-\d{2}-\d{2}$/u.test(SUBSCRIPTION_MODEL_INDEX_DATE));
			for (const vendor of SUBSCRIPTION_VENDORS) {
				const entry = SUBSCRIPTION_MODEL_INDEX[vendor];
				ok(entry.sources.length > 0 && entry.sources.every((url) => url.startsWith("https://")));
				ok(entry.cliModelDiscovery.binary.length > 0 && entry.cliModelDiscovery.protocol.length > 0);
				strictEqual(entry.cliModelDiscovery.nonInteractiveCommand, vendor === "antigravity" ? "agy models" : null);
			}
			strictEqual(SUBSCRIPTION_MODEL_INDEX.antigravity.eligibility, "fleet-workers");

			const builtinAgents = readdirSync(path.join(process.cwd(), "src/domains/agents/builtins"))
				.filter((name) => name.endsWith(".md"))
				.map((name) => name.slice(0, -".md".length))
				.sort();
			deepStrictEqual(Object.keys(AGENT_SLOTS).sort(), builtinAgents);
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

			ok(!listTierModels("claude", "pro").some((m) => m.classes.includes("fable-class")));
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
			strictEqual(
				resolveSubscriptionRoleMap({ primary: seat("x", "claude", { tier: "unknown-tier" }) }).inventorySource,
				"none",
			);
		});

		it("classifies known, dotted, hyphenated, dated, and dual-class model ids without misreading dates", () => {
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
			deepStrictEqual(neon.classes, ["opus-class", "sonnet-class"]);
			strictEqual(fable.family, "anthropic");
			deepStrictEqual(fable.classes, ["fable-class"]);
			ok(claudeNewer.rank > bracket.rank && bracket.rank > claudeBase.rank);
			ok(claudeBase.rank > claudeDated.rank && claudeDated.rank > alias.rank);
			deepStrictEqual(legacy.classes, ["sonnet-class"]);
			deepStrictEqual(codexMini.classes, ["haiku-class"]);

			for (const bad of ["claude-opus-5-5:free", "gpt-6-luna trailing garbage", "auto", "grok-4.7", "kimi-k3"]) {
				strictEqual(classifyModelId(bad, "copilot"), null);
			}
		});
	});

	describe("subscription role resolver", () => {
		it("assigns full Anthropic, GPT, and Gemini family mappings with Neon covering both opus-class and sonnet-class", () => {
			const cases = [
				{
					primary: CLAUDE_MAX,
					family: "anthropic" as const,
					models: {
						"panos-chat": "claude-opus-5-5",
						"critical-verdicts": "claude-opus-5-5",
						"harness-mechanics": "claude-haiku-5-5",
						memory: "claude-haiku-5-5",
						"portable-compaction": "claude-haiku-5-5",
						workers: "claude-sonnet-5-5",
						architect: "claude-fable-5-2",
					},
				},
				{
					primary: CODEX_PLUS,
					family: "openai" as const,
					models: {
						"panos-chat": "gpt-6.2-sol",
						"critical-verdicts": "gpt-6.2-sol",
						"harness-mechanics": "gpt-6-luna",
						memory: "gpt-6-luna",
						"portable-compaction": "gpt-6-luna",
						workers: "gpt-6.1-terra",
						architect: "gpt-6.2-astra",
					},
				},
				{
					primary: seat("copilot", "copilot", { runtimeId: "copilot-sdk", tier: "pro-plus", preferredFamily: "google" }),
					family: "google" as const,
					models: {
						"panos-chat": "gemini-4-neon",
						"critical-verdicts": "gemini-4-neon",
						workers: "gemini-4-neon",
						"harness-mechanics": "gemini-4-hydrogen",
						memory: "gemini-4-hydrogen",
						"portable-compaction": "gemini-4-hydrogen",
						architect: "gemini-4-carbon",
					},
				},
			];
			for (const { primary, family, models } of cases) {
				const plan = resolveSubscriptionRoleMap({ primary });
				strictEqual(plan.preferredFamily, family);
				strictEqual(plan.inventorySource, "tier-index");
				expectExactModels(plan, models);
			}
		});

		it("falls back within the same family on Copilot Pro when Opus and Fable are unavailable", () => {
			const plan = resolveSubscriptionRoleMap({
				primary: seat("copilot-pro", "copilot", { runtimeId: "copilot-sdk", tier: "pro", preferredFamily: "anthropic" }),
				// Even with Claude Max connected, same-family fallback on the Copilot seat runs first.
				otherConnections: [CLAUDE_MAX],
			});
			for (const role of ["panos-chat", "critical-verdicts", "architect"] as const) {
				const a = plan.roles[role];
				strictEqual(a.resolution, "same-family-fallback");
				strictEqual(a.assigned.connectionId, "copilot-pro");
				strictEqual(a.assigned.modelId, "claude-sonnet-5.5");
				strictEqual(a.assigned.assignedClass, "sonnet-class");
			}
			strictEqual(plan.roles.workers.resolution, "exact");
			strictEqual(plan.roles.workers.assigned?.modelId, "claude-sonnet-5.5");
			strictEqual(plan.roles.memory.resolution, "exact");
			strictEqual(plan.roles.memory.assigned?.modelId, "claude-haiku-5.5");
		});

		it("handles usage-credit, admin-opt-in, and CLI-reported overrides across Claude Pro, Codex Enterprise, and Copilot Business", () => {
			const claudePro = seat("claude-pro", "claude", { runtimeId: "anthropic-max", tier: "pro" });
			const proDefault = resolveSubscriptionRoleMap({ primary: claudePro });
			strictEqual(proDefault.roles.architect.resolution, "same-family-fallback");
			strictEqual(proDefault.roles.architect.assigned?.modelId, "claude-opus-5-5");

			const proCredits = resolveSubscriptionRoleMap({ primary: { ...claudePro, includeUsageCreditModels: true } });
			strictEqual(proCredits.roles.architect.resolution, "exact");
			strictEqual(proCredits.roles.architect.assigned?.modelId, "claude-fable-5-2");

			const codexEnt = seat("codex-ent", "codex", { runtimeId: "openai-codex", tier: "enterprise" });
			const entDefault = resolveSubscriptionRoleMap({ primary: codexEnt });
			strictEqual(entDefault.roles["panos-chat"].resolution, "exact");
			strictEqual(entDefault.roles["panos-chat"].assigned?.modelId, "gpt-6-sol");
			strictEqual(entDefault.roles.architect.resolution, "same-family-fallback");
			strictEqual(entDefault.roles.architect.assigned?.modelId, "gpt-6-sol");

			const entCli = resolveSubscriptionRoleMap({
				primary: { ...codexEnt, reportedModels: ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"] },
			});
			strictEqual(entCli.inventorySource, "cli-reported");
			strictEqual(entCli.roles["panos-chat"].assigned?.modelId, "gpt-6.2-sol");
			strictEqual(entCli.roles.architect.resolution, "exact");
			strictEqual(entCli.roles.architect.assigned?.modelId, "gpt-6.2-astra");

			const biz = seat("copilot-biz", "copilot", {
				runtimeId: "copilot-sdk",
				tier: "business",
				preferredFamily: "anthropic",
			});
			const bizDefault = resolveSubscriptionRoleMap({ primary: biz });
			strictEqual(bizDefault.roles["panos-chat"].resolution, "exact");
			strictEqual(bizDefault.roles["panos-chat"].assigned?.modelId, "claude-opus-5.5");
			strictEqual(bizDefault.roles.architect.resolution, "same-family-fallback");
			strictEqual(bizDefault.roles.architect.assigned?.modelId, "claude-opus-5.5");

			const bizAdmin = resolveSubscriptionRoleMap({ primary: { ...biz, includeAdminOptInModels: true } });
			strictEqual(bizAdmin.roles.architect.resolution, "exact");
			strictEqual(bizAdmin.roles.architect.assigned?.modelId, "claude-fable-5.2");
		});

		it("handles missing haiku-class, missing sonnet-class, single-model seats, and inferred multi-family preference", () => {
			const noHaiku = resolveSubscriptionRoleMap({
				primary: seat("claude-r", "claude", { reportedModels: ["claude-opus-5-5", "claude-sonnet-5-5"] }),
			});
			for (const role of ["memory", "portable-compaction", "harness-mechanics"] as const) {
				strictEqual(noHaiku.roles[role].resolution, "same-family-fallback");
				strictEqual(noHaiku.roles[role].assigned?.modelId, "claude-sonnet-5-5");
			}

			const noTerra = resolveSubscriptionRoleMap({
				primary: seat("codex-r", "codex", { reportedModels: ["gpt-6.2-sol", "gpt-6-luna"] }),
			});
			for (const role of ["workers", "architect"] as const) {
				strictEqual(noTerra.roles[role].resolution, "same-family-fallback");
				strictEqual(noTerra.roles[role].assigned?.modelId, "gpt-6.2-sol");
			}

			const lunaOnly = resolveSubscriptionRoleMap({ primary: seat("codex-free", "codex", { tier: "free" }) });
			strictEqual(lunaOnly.roles.memory.resolution, "exact");
			strictEqual(lunaOnly.roles.memory.assigned?.modelId, "gpt-6-luna");
			for (const role of ["panos-chat", "architect"] as const) {
				strictEqual(lunaOnly.roles[role].resolution, "same-family-fallback");
				strictEqual(lunaOnly.roles[role].assigned?.modelId, "gpt-6-luna");
			}

			const inferredOpenAi = resolveSubscriptionRoleMap({
				primary: seat("copilot-openai", "copilot", {
					runtimeId: "copilot-sdk",
					reportedModels: ["auto", "gpt-6.2-sol-healthcare", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna", "gpt-6.2-astra"],
				}),
			});
			strictEqual(inferredOpenAi.preferredFamily, "openai");
			strictEqual(inferredOpenAi.roles["panos-chat"].assigned?.modelId, "gpt-6.2-sol");
			strictEqual(inferredOpenAi.roles.architect.assigned?.modelId, "gpt-6.2-astra");
		});

		it("proposes connected subscriptions by family and fallback distance without silent cross-account routing", () => {
			// Primary lacks Anthropic; Claude Max is proposed for every role.
			const absentFamily = resolveSubscriptionRoleMap({
				primary: seat("copilot-org", "copilot", {
					runtimeId: "copilot-sdk",
					preferredFamily: "anthropic",
					reportedModels: ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"],
				}),
				otherConnections: [CLAUDE_MAX],
			});
			for (const roleDef of PANCODE_ROLE_DEFINITIONS) {
				expectProposal(absentFamily.roles[roleDef.id], "claude-max", undefined, "same-family-exact");
			}
			expectProposal(absentFamily.roles["panos-chat"], "claude-max", "claude-opus-5-5");
			expectProposal(absentFamily.roles.architect, "claude-max", "claude-fable-5-2");

			// Copilot Free offers auto only: proposes Codex when connected, unassigned when standalone.
			const withCodex = resolveSubscriptionRoleMap({ primary: COPILOT_FREE, otherConnections: [CODEX_PLUS] });
			expectProposal(withCodex.roles["panos-chat"], "codex-plus", "gpt-6.2-sol", "other-family-exact");
			const standalone = resolveSubscriptionRoleMap({ primary: COPILOT_FREE });
			for (const roleDef of PANCODE_ROLE_DEFINITIONS) {
				strictEqual(standalone.roles[roleDef.id].resolution, "unassigned");
				strictEqual(standalone.roles[roleDef.id].assigned, null);
			}

			// Same-family beats other-family regardless of connection order.
			const multiOther = resolveSubscriptionRoleMap({
				primary: seat("copilot-org", "copilot", {
					runtimeId: "copilot-sdk",
					preferredFamily: "anthropic",
					reportedModels: ["auto", "grok-4.7", "kimi-k3"],
				}),
				otherConnections: [CODEX_PLUS, { ...CLAUDE_MAX, tier: "max-20x" }],
			});
			expectProposal(multiOther.roles["panos-chat"], "claude-max", undefined, "same-family-exact");

			// Closer fallback class beats a higher version number in a farther fallback class.
			const closerFallback = resolveSubscriptionRoleMap({
				primary: { ...COPILOT_FREE, preferredFamily: "anthropic" },
				otherConnections: [
					seat("claude-haiku-only", "claude", { reportedModels: ["claude-haiku-5-5"] }),
					seat("claude-opus-5", "claude", { reportedModels: ["claude-opus-5"] }),
				],
			});
			expectProposal(closerFallback.roles.architect, "claude-opus-5", "claude-opus-5");

			// Same-seat alternative picks the closest other-family class without silently switching families.
			const sameSeat = resolveSubscriptionRoleMap({
				primary: seat("copilot-org", "copilot", {
					runtimeId: "copilot-sdk",
					preferredFamily: "anthropic",
					reportedModels: ["gpt-6-luna", "gemini-4-carbon", "gemini-4-neon"],
				}),
			});
			const panos = sameSeat.roles["panos-chat"];
			strictEqual(panos.resolution, "unassigned");
			strictEqual(panos.assigned, null);
			strictEqual(panos.sameSeatAlternative?.connectionId, "copilot-org");
			strictEqual(panos.sameSeatAlternative?.modelId, "gemini-4-neon");
			strictEqual(panos.sameSeatAlternative?.family, "google");
			strictEqual(sameSeat.roles.architect.resolution, "unassigned");
			strictEqual(sameSeat.roles.architect.sameSeatAlternative?.modelId, "gemini-4-carbon");
		});

		it("keeps worker-only runtimes off chat surfaces and gives Antigravity only the workers role", () => {
			const withChatPeer = resolveSubscriptionRoleMap({
				primary: seat("claude-sdk-seat", "claude", { runtimeId: "claude-sdk", tier: "max-5x" }),
				otherConnections: [CODEX_PLUS],
			});
			for (const role of ["panos-chat", "memory", "portable-compaction"] as const) {
				expectProposal(withChatPeer.roles[role], "codex-plus");
			}
			for (const role of ["critical-verdicts", "harness-mechanics", "workers", "architect"] as const) {
				strictEqual(withChatPeer.roles[role].resolution, "exact");
				strictEqual(withChatPeer.roles[role].assigned?.connectionId, "claude-sdk-seat");
			}

			const workerOnlyAlone = resolveSubscriptionRoleMap({
				primary: seat("codex-cli-seat", "codex", { runtimeId: "codex-cli", tier: "pro" }),
			});
			for (const role of ["panos-chat", "memory", "portable-compaction"] as const) {
				strictEqual(workerOnlyAlone.roles[role].resolution, "unassigned");
			}
			strictEqual(workerOnlyAlone.roles.workers.resolution, "exact");
			strictEqual(workerOnlyAlone.roles.workers.assigned?.modelId, "gpt-6.1-terra");

			const primaryAgy = resolveSubscriptionRoleMap({
				primary: seat("agy", "antigravity", {
					tier: "ultra",
					reportedModels: ["gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen"],
				}),
			});
			strictEqual(primaryAgy.roles.workers.resolution, "exact");
			strictEqual(primaryAgy.roles.workers.assigned?.modelId, "gemini-4-neon");
			for (const roleDef of PANCODE_ROLE_DEFINITIONS) {
				if (roleDef.id === "workers") continue;
				strictEqual(primaryAgy.roles[roleDef.id].resolution, "unassigned");
				strictEqual(primaryAgy.roles[roleDef.id].assigned, null);
			}

			const agyAsOther = resolveSubscriptionRoleMap({
				primary: COPILOT_FREE,
				otherConnections: [seat("agy", "antigravity", { tier: "ultra" })],
			});
			expectProposal(agyAsOther.roles.workers, "agy");
			for (const roleDef of PANCODE_ROLE_DEFINITIONS) {
				if (roleDef.id === "workers") continue;
				strictEqual(agyAsOther.roles[roleDef.id].resolution, "unassigned");
			}
		});
	});

	describe("role map settings diff builder", () => {
		const preset = (settings: PancodeSettings, name: string) => settings.presets[name] as PresetBody;

		it("emits one presets change for the primary seat, keeps other presets and pins, validates, and stays idempotent", () => {
			const current = settingsWithConnections([{ id: "codex-plus", runtime: "openai-codex", defaultModel: "gpt-6-luna" }]);
			current.presets = {
				use: null,
				other: { workers: "codex-plus/gpt-6-luna" },
				"codex-plus": { judge: "codex-plus/gpt-6-luna", agents: { "my-custom-agent": "critical" } },
			};

			const plan = resolveSubscriptionRoleMap({ primary: CODEX_PLUS });
			const diff = buildRoleMapSettingsDiff(plan, current);
			strictEqual(diff.proposals.length, 0);
			strictEqual(diff.unassigned.length, 0);
			deepStrictEqual(
				diff.changes.map((change) => change.path),
				["presets"],
			);

			const applied = applyAndValidate(current, diff.changes);
			strictEqual(applied.presets.use, "codex-plus");
			deepStrictEqual(preset(applied, "codex-plus"), {
				judge: "codex-plus/gpt-6-luna",
				agents: { "my-custom-agent": "critical" },
				chat: "codex-plus/gpt-6.2-sol",
				critical: "codex-plus/gpt-6.2-sol",
				harness: "codex-plus/gpt-6-luna",
				memory: "codex-plus/gpt-6-luna",
				compaction: "codex-plus/gpt-6-luna",
				workers: "codex-plus/gpt-6.1-terra",
				architect: "codex-plus/gpt-6.2-astra",
			});
			deepStrictEqual(preset(applied, "other"), { workers: "codex-plus/gpt-6-luna" });

			const idempotent = buildRoleMapSettingsDiff(plan, applied);
			deepStrictEqual(idempotent.changes, []);
			deepStrictEqual(idempotent.patch, {});
		});

		it("writes a new connection's routes to its own preset and makes it active", () => {
			const current = settingsWithConnections([
				{ id: "old-codex", runtime: "openai-codex", defaultModel: "gpt-6.2-sol" },
				{ id: "new-codex", runtime: "openai-codex", defaultModel: "gpt-6-luna" },
			]);
			current.presets = { use: "old-codex", "old-codex": { chat: "old-codex/gpt-6.2-sol" } };

			const plan = resolveSubscriptionRoleMap({ primary: { ...CODEX_PLUS, connectionId: "new-codex" } });
			const applied = applyAndValidate(current, buildRoleMapSettingsDiff(plan, current).changes);
			strictEqual(applied.presets.use, "new-codex");
			strictEqual(preset(applied, "new-codex").chat, "new-codex/gpt-6.2-sol");
			strictEqual(preset(applied, "new-codex").workers, "new-codex/gpt-6.1-terra");
			strictEqual(preset(applied, "new-codex").memory, "new-codex/gpt-6-luna");
			deepStrictEqual(preset(applied, "old-codex"), { chat: "old-codex/gpt-6.2-sol" });
		});

		it("withholds cross-subscription proposals until accepted and bases remaining proposal previews on post-active state", () => {
			const current = settingsWithConnections([
				{ id: "copilot-org", runtime: "copilot-sdk", defaultModel: "gpt-6-luna" },
				{ id: "claude-max", runtime: "anthropic-max", defaultModel: "claude-opus-5-5" },
			]);
			const plan = resolveSubscriptionRoleMap({
				primary: seat("copilot-org", "copilot", {
					runtimeId: "copilot-sdk",
					preferredFamily: "anthropic",
					reportedModels: ["gpt-6.2-sol", "gpt-6-luna"],
				}),
				otherConnections: [CLAUDE_MAX],
			});

			const unapproved = buildRoleMapSettingsDiff(plan, current);
			deepStrictEqual(unapproved.changes, []);
			deepStrictEqual(unapproved.patch, {});
			strictEqual(unapproved.proposals.length, PANCODE_ROLE_DEFINITIONS.length);
			ok(unapproved.proposals.every((e) => e.proposal.connectionId === "claude-max" && e.changes.length > 0));

			const acceptedRoles: PanCodeRoleId[] = ["panos-chat", "architect"];
			const approved = buildRoleMapSettingsDiff(plan, current, { acceptedProposals: acceptedRoles });
			strictEqual(approved.proposals.length, PANCODE_ROLE_DEFINITIONS.length - acceptedRoles.length);
			const applied = applyAndValidate(current, approved.changes);
			strictEqual(preset(applied, "copilot-org").chat, "claude-max/claude-opus-5-5");
			strictEqual(preset(applied, "copilot-org").architect, "claude-max/claude-fable-5-2");
			strictEqual(preset(applied, "copilot-org").memory, undefined);

			const workerProposal = approved.proposals.find((entry) => entry.role === "workers");
			ok(workerProposal);
			const afterWorker = applyAndValidate(applied, workerProposal.changes);
			strictEqual(preset(afterWorker, "copilot-org").architect, "claude-max/claude-fable-5-2");
			strictEqual(preset(afterWorker, "copilot-org").workers, "claude-max/claude-sonnet-5-5");
		});

		it("leaves Antigravity's workers role unassigned and validates mixed worker-only primary plus accepted chat proposals", () => {
			const agyCurrent = settingsWithConnections([
				{ id: "agy", runtime: "antigravity" },
				{ id: "cop", runtime: "copilot-sdk", defaultModel: "claude-sonnet-5.5" },
			]);
			const agyDiff = buildRoleMapSettingsDiff(
				resolveSubscriptionRoleMap({ primary: seat("agy", "antigravity", { reportedModels: ["gemini-4-neon"] }) }),
				agyCurrent,
			);
			deepStrictEqual(agyDiff.changes, []);
			const workers = agyDiff.unassigned.find((entry) => entry.role === "workers");
			ok(workers && /serves only workspace-edit agents/u.test(workers.reason));

			const current = settingsWithConnections([
				{ id: "claude-sdk-seat", runtime: "claude-sdk", defaultModel: "claude-sonnet-5-5" },
				{ id: "codex-plus", runtime: "openai-codex", defaultModel: "gpt-6-luna" },
			]);
			const plan = resolveSubscriptionRoleMap({
				primary: seat("claude-sdk-seat", "claude", { runtimeId: "claude-sdk", tier: "max-5x" }),
				otherConnections: [CODEX_PLUS],
			});
			const baseDiff = buildRoleMapSettingsDiff(plan, current);
			const base = applyAndValidate(current, baseDiff.changes);
			ok(preset(base, "claude-sdk-seat").chat === undefined && preset(base, "claude-sdk-seat").memory === undefined);
			strictEqual(baseDiff.proposals.length, 3);

			const mergedDiff = buildRoleMapSettingsDiff(plan, current, {
				acceptedProposals: ["panos-chat", "memory", "portable-compaction"],
			});
			strictEqual(mergedDiff.proposals.length, 0);
			const applied = applyAndValidate(current, mergedDiff.changes);
			strictEqual(preset(applied, "claude-sdk-seat").chat, "codex-plus/gpt-6.2-sol");
			strictEqual(preset(applied, "claude-sdk-seat").memory, "codex-plus/gpt-6-luna");
			strictEqual(preset(applied, "claude-sdk-seat").compaction, "codex-plus/gpt-6-luna");
			strictEqual(preset(applied, "claude-sdk-seat").workers, "claude-sdk-seat/claude-sonnet-5-5");
			strictEqual(preset(applied, "claude-sdk-seat").architect, "claude-sdk-seat/claude-fable-5-2");
		});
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
