// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { readdirSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import type { PancodeSettings } from "../../src/core/config.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { applyControlValue, type SettingsRuntimeFacts } from "../../src/core/settings-controls.js";
import { validateSettings } from "../../src/core/settings-validate.js";
import {
	buildRoleMapSettingsDiff,
	classifyModelId,
	listTierModels,
	PANCODE_ROLE_DEFINITIONS,
	type PanCodeRoleId,
	type RoleMapSettingsLeafPath,
	resolveSubscriptionRoleMap,
	SUBSCRIPTION_MODEL_INDEX,
	SUBSCRIPTION_MODEL_INDEX_DATE,
	SUBSCRIPTION_VENDORS,
	subscriptionVendorForRuntime,
} from "../../src/domains/providers/model-role-map.js";

const ALLOWED_DIFF_PATHS: ReadonlySet<RoleMapSettingsLeafPath> = new Set([
	"chat.connection",
	"chat.model",
	"fleet.default.connection",
	"fleet.default.model",
	"fleet.profiles",
	"fleet.agentProfiles",
	"context.memory.connection",
	"context.memory.model",
	"context.compaction.provider",
	"context.compaction.model",
]);

const RUNTIME_FACTS: SettingsRuntimeFacts = {
	localNative: () => false,
	workerOnly: (runtimeId) => ["claude-code", "claude-sdk", "codex-cli", "opencode-cli", "pi-cli"].includes(runtimeId),
};

function settingsWithConnections(connections: PancodeSettings["connections"]): PancodeSettings {
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.connections = connections;
	return settings;
}

describe("subscription model index and classification", () => {
	it("ships dated vendor tables with source URLs, CLI discovery notes, and all 16 built-in agents", () => {
		ok(/^\d{4}-\d{2}-\d{2}$/u.test(SUBSCRIPTION_MODEL_INDEX_DATE));
		for (const vendor of SUBSCRIPTION_VENDORS) {
			const entry = SUBSCRIPTION_MODEL_INDEX[vendor];
			ok(entry.sources.length > 0, `${vendor} must cite public sources`);
			for (const url of entry.sources) ok(url.startsWith("https://"), `${vendor} source URL: ${url}`);
			ok(entry.cliModelDiscovery.binary.length > 0);
			ok(entry.cliModelDiscovery.protocol.length > 0);
		}
		strictEqual(SUBSCRIPTION_MODEL_INDEX.antigravity.eligibility, "acp-peer-only");
		strictEqual(SUBSCRIPTION_MODEL_INDEX.antigravity.cliModelDiscovery.nonInteractiveCommand, "agy models");
		strictEqual(SUBSCRIPTION_MODEL_INDEX.claude.cliModelDiscovery.nonInteractiveCommand, null);
		strictEqual(SUBSCRIPTION_MODEL_INDEX.codex.cliModelDiscovery.nonInteractiveCommand, null);
		strictEqual(SUBSCRIPTION_MODEL_INDEX.copilot.cliModelDiscovery.nonInteractiveCommand, null);

		const builtinsDir = path.join(process.cwd(), "src/domains/agents/builtins");
		const builtinAgents = readdirSync(builtinsDir)
			.filter((name) => name.endsWith(".md"))
			.map((name) => name.slice(0, -".md".length))
			.sort();
		const mappedAgents = PANCODE_ROLE_DEFINITIONS.flatMap((role) => role.agentIds).sort();
		deepStrictEqual(mappedAgents, builtinAgents);
	});

	it("maps subscription runtimes and filters usage-credit and admin-opt-in models cleanly", () => {
		strictEqual(subscriptionVendorForRuntime("anthropic-max"), "claude");
		strictEqual(subscriptionVendorForRuntime("claude-sdk"), "claude");
		strictEqual(subscriptionVendorForRuntime("claude-code"), "claude");
		strictEqual(subscriptionVendorForRuntime("openai-codex"), "codex");
		strictEqual(subscriptionVendorForRuntime("codex-cli"), "codex");
		strictEqual(subscriptionVendorForRuntime("copilot-sdk"), "copilot");
		strictEqual(subscriptionVendorForRuntime("antigravity"), "antigravity");
		strictEqual(subscriptionVendorForRuntime("anthropic"), null);
		strictEqual(subscriptionVendorForRuntime("ollama"), null);
		strictEqual(subscriptionVendorForRuntime("constructor"), null);

		const claudeProDefault = listTierModels("claude", "pro");
		ok(!claudeProDefault.some((model) => model.classes.includes("fable-class")));
		const claudeProCredits = listTierModels("claude", "pro", { includeUsageCreditModels: true });
		ok(claudeProCredits.some((model) => model.id === "claude-fable-5-2"));

		const codexEnterpriseDefault = listTierModels("codex", "enterprise");
		ok(!codexEnterpriseDefault.some((model) => model.id === "gpt-6.2-sol"));
		ok(codexEnterpriseDefault.some((model) => model.id === "gpt-6.1-sol"));
		const codexEnterpriseAdmin = listTierModels("codex", "enterprise", { includeAdminOptInModels: true });
		ok(codexEnterpriseAdmin.some((model) => model.id === "gpt-6.2-sol"));
		ok(codexEnterpriseAdmin.some((model) => model.id === "gpt-6.2-astra"));
		deepStrictEqual(listTierModels("claude", "unknown-tier"), []);
		deepStrictEqual(listTierModels("claude", "constructor"), []);
		strictEqual(
			resolveSubscriptionRoleMap({ primary: { connectionId: "x", vendor: "claude", tier: "unknown-tier" } })
				.inventorySource,
			"none",
		);
	});

	it("classifies known, dotted, hyphenated, dated, and dual-class model ids without misreading dates", () => {
		const neon = classifyModelId("gemini-4-neon", "copilot");
		ok(neon);
		strictEqual(neon.family, "google");
		deepStrictEqual(neon.classes, ["opus-class", "sonnet-class"]);

		const claudeDotted = classifyModelId("claude-fable-5.2", "copilot");
		ok(claudeDotted);
		strictEqual(claudeDotted.family, "anthropic");
		deepStrictEqual(claudeDotted.classes, ["fable-class"]);

		const claudeDated = classifyModelId("claude-opus-5-20261101", "claude");
		const claudeBase = classifyModelId("claude-opus-5", "claude");
		const claudeNewer = classifyModelId("claude-opus-5-5", "claude");
		ok(claudeDated && claudeBase && claudeNewer);
		ok(claudeNewer.rank > claudeBase.rank);
		ok(claudeBase.rank > claudeDated.rank);

		const bareAlias = classifyModelId("opus", "claude");
		const bracketVariant = classifyModelId("claude-opus-5-5[1m]", "claude");
		const legacyClaude = classifyModelId("claude-3-7-sonnet-latest", "claude");
		const codexMini = classifyModelId("gpt-5.1-codex-mini", "codex");
		ok(bareAlias && bracketVariant && legacyClaude && codexMini);
		ok(claudeDated.rank > bareAlias.rank);
		ok(claudeNewer.rank > bracketVariant.rank && bracketVariant.rank > claudeBase.rank);
		deepStrictEqual(legacyClaude.classes, ["sonnet-class"]);
		deepStrictEqual(codexMini.classes, ["haiku-class"]);

		strictEqual(classifyModelId("claude-opus-5-5:free", "claude"), null);
		strictEqual(classifyModelId("gpt-6-luna trailing garbage", "codex"), null);
		strictEqual(classifyModelId("auto", "copilot"), null);
		strictEqual(classifyModelId("grok-4.7", "copilot"), null);
		strictEqual(classifyModelId("kimi-k3", "copilot"), null);
	});
});

describe("subscription role resolver", () => {
	it("assigns the full Anthropic family mapping on Claude Max", () => {
		const plan = resolveSubscriptionRoleMap({
			primary: { connectionId: "claude-max", vendor: "claude", runtimeId: "anthropic-max", tier: "max-5x" },
		});
		strictEqual(plan.acpPeerOnly, false);
		strictEqual(plan.preferredFamily, "anthropic");
		strictEqual(plan.inventorySource, "tier-index");
		strictEqual(plan.roles["panos-chat"].resolution, "exact");
		strictEqual(plan.roles["panos-chat"].assigned?.modelId, "claude-opus-5-5");
		strictEqual(plan.roles["critical-verdicts"].resolution, "exact");
		strictEqual(plan.roles["critical-verdicts"].assigned?.modelId, "claude-opus-5-5");
		strictEqual(plan.roles["harness-mechanics"].resolution, "exact");
		strictEqual(plan.roles["harness-mechanics"].assigned?.modelId, "claude-haiku-5-5");
		strictEqual(plan.roles.memory.resolution, "exact");
		strictEqual(plan.roles.memory.assigned?.modelId, "claude-haiku-5-5");
		strictEqual(plan.roles["portable-compaction"].resolution, "exact");
		strictEqual(plan.roles["portable-compaction"].assigned?.modelId, "claude-haiku-5-5");
		strictEqual(plan.roles.workers.resolution, "exact");
		strictEqual(plan.roles.workers.assigned?.modelId, "claude-sonnet-5-5");
		strictEqual(plan.roles.architect.resolution, "exact");
		strictEqual(plan.roles.architect.assigned?.modelId, "claude-fable-5-2");
	});

	it("assigns the full GPT family mapping on Codex Plus and Pro", () => {
		const plan = resolveSubscriptionRoleMap({
			primary: { connectionId: "codex-plus", vendor: "codex", runtimeId: "openai-codex", tier: "plus" },
		});
		strictEqual(plan.preferredFamily, "openai");
		strictEqual(plan.roles["panos-chat"].assigned?.modelId, "gpt-6.2-sol");
		strictEqual(plan.roles["critical-verdicts"].assigned?.modelId, "gpt-6.2-sol");
		strictEqual(plan.roles["harness-mechanics"].assigned?.modelId, "gpt-6-luna");
		strictEqual(plan.roles.memory.assigned?.modelId, "gpt-6-luna");
		strictEqual(plan.roles["portable-compaction"].assigned?.modelId, "gpt-6-luna");
		strictEqual(plan.roles.workers.assigned?.modelId, "gpt-6.1-terra");
		strictEqual(plan.roles.architect.assigned?.modelId, "gpt-6.2-astra");
		for (const roleDef of PANCODE_ROLE_DEFINITIONS) {
			strictEqual(plan.roles[roleDef.id].resolution, "exact");
		}
	});

	it("assigns the full Gemini family mapping on Copilot Pro+ with Neon covering both opus-class and sonnet-class", () => {
		const plan = resolveSubscriptionRoleMap({
			primary: {
				connectionId: "copilot",
				vendor: "copilot",
				runtimeId: "copilot-sdk",
				tier: "pro-plus",
				preferredFamily: "google",
			},
		});
		strictEqual(plan.preferredFamily, "google");
		strictEqual(plan.roles["panos-chat"].resolution, "exact");
		strictEqual(plan.roles["panos-chat"].assigned?.modelId, "gemini-4-neon");
		strictEqual(plan.roles["critical-verdicts"].resolution, "exact");
		strictEqual(plan.roles["critical-verdicts"].assigned?.modelId, "gemini-4-neon");
		strictEqual(plan.roles.workers.resolution, "exact");
		strictEqual(plan.roles.workers.assigned?.modelId, "gemini-4-neon");
		strictEqual(plan.roles["harness-mechanics"].resolution, "exact");
		strictEqual(plan.roles["harness-mechanics"].assigned?.modelId, "gemini-4-hydrogen");
		strictEqual(plan.roles.memory.resolution, "exact");
		strictEqual(plan.roles.memory.assigned?.modelId, "gemini-4-hydrogen");
		strictEqual(plan.roles["portable-compaction"].resolution, "exact");
		strictEqual(plan.roles["portable-compaction"].assigned?.modelId, "gemini-4-hydrogen");
		strictEqual(plan.roles.architect.resolution, "exact");
		strictEqual(plan.roles.architect.assigned?.modelId, "gemini-4-carbon");
	});

	it("falls back within the same family on Copilot Pro when Opus and Fable are unavailable", () => {
		const plan = resolveSubscriptionRoleMap({
			primary: {
				connectionId: "copilot-pro",
				vendor: "copilot",
				runtimeId: "copilot-sdk",
				tier: "pro",
				preferredFamily: "anthropic",
			},
			// Even with Claude Max connected, same-family fallback on the Copilot seat runs first.
			otherConnections: [{ connectionId: "claude-max", vendor: "claude", runtimeId: "anthropic-max", tier: "max-5x" }],
		});
		for (const fallbackRole of ["panos-chat", "critical-verdicts", "architect"] as const) {
			const assignment = plan.roles[fallbackRole];
			strictEqual(assignment.resolution, "same-family-fallback");
			strictEqual(assignment.assigned.connectionId, "copilot-pro");
			strictEqual(assignment.assigned.modelId, "claude-sonnet-5.5");
			strictEqual(assignment.assigned.assignedClass, "sonnet-class");
		}
		strictEqual(plan.roles.workers.resolution, "exact");
		strictEqual(plan.roles.workers.assigned?.modelId, "claude-sonnet-5.5");
		strictEqual(plan.roles.memory.resolution, "exact");
		strictEqual(plan.roles.memory.assigned?.modelId, "claude-haiku-5.5");
	});

	it("falls back on Claude Pro for credit-gated Fable and lets CLI-reported models override Enterprise defaults", () => {
		const claudePro = resolveSubscriptionRoleMap({
			primary: { connectionId: "claude-pro", vendor: "claude", runtimeId: "anthropic-max", tier: "pro" },
		});
		strictEqual(claudePro.roles.architect.resolution, "same-family-fallback");
		strictEqual(claudePro.roles.architect.assigned?.modelId, "claude-opus-5-5");

		const claudeProWithCredits = resolveSubscriptionRoleMap({
			primary: {
				connectionId: "claude-pro",
				vendor: "claude",
				runtimeId: "anthropic-max",
				tier: "pro",
				includeUsageCreditModels: true,
			},
		});
		strictEqual(claudeProWithCredits.roles.architect.resolution, "exact");
		strictEqual(claudeProWithCredits.roles.architect.assigned?.modelId, "claude-fable-5-2");

		const codexEnterpriseTierOnly = resolveSubscriptionRoleMap({
			primary: { connectionId: "codex-ent", vendor: "codex", runtimeId: "openai-codex", tier: "enterprise" },
		});
		strictEqual(codexEnterpriseTierOnly.roles["panos-chat"].resolution, "exact");
		strictEqual(codexEnterpriseTierOnly.roles["panos-chat"].assigned?.modelId, "gpt-6.1-sol");
		strictEqual(codexEnterpriseTierOnly.roles.architect.resolution, "same-family-fallback");
		strictEqual(codexEnterpriseTierOnly.roles.architect.assigned?.modelId, "gpt-6.1-sol");

		const codexEnterpriseCli = resolveSubscriptionRoleMap({
			primary: {
				connectionId: "codex-ent",
				vendor: "codex",
				runtimeId: "openai-codex",
				tier: "enterprise",
				reportedModels: ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"],
			},
		});
		strictEqual(codexEnterpriseCli.inventorySource, "cli-reported");
		strictEqual(codexEnterpriseCli.roles["panos-chat"].assigned?.modelId, "gpt-6.2-sol");
		strictEqual(codexEnterpriseCli.roles.architect.resolution, "exact");
		strictEqual(codexEnterpriseCli.roles.architect.assigned?.modelId, "gpt-6.2-astra");
	});

	it("handles missing haiku-class, missing sonnet-class, and single-model seats with same-family fallback", () => {
		const noHaiku = resolveSubscriptionRoleMap({
			primary: {
				connectionId: "claude-restricted",
				vendor: "claude",
				reportedModels: ["claude-opus-5-5", "claude-sonnet-5-5"],
			},
		});
		strictEqual(noHaiku.roles.memory.resolution, "same-family-fallback");
		strictEqual(noHaiku.roles.memory.assigned?.modelId, "claude-sonnet-5-5");
		strictEqual(noHaiku.roles["portable-compaction"].assigned?.modelId, "claude-sonnet-5-5");
		strictEqual(noHaiku.roles["harness-mechanics"].assigned?.modelId, "claude-sonnet-5-5");

		const noTerra = resolveSubscriptionRoleMap({
			primary: {
				connectionId: "codex-restricted",
				vendor: "codex",
				reportedModels: ["gpt-6.2-sol", "gpt-6-luna"],
			},
		});
		strictEqual(noTerra.roles.workers.resolution, "same-family-fallback");
		strictEqual(noTerra.roles.workers.assigned?.modelId, "gpt-6.2-sol");
		strictEqual(noTerra.roles.architect.resolution, "same-family-fallback");
		strictEqual(noTerra.roles.architect.assigned?.modelId, "gpt-6.2-sol");

		const lunaOnly = resolveSubscriptionRoleMap({
			primary: { connectionId: "codex-free", vendor: "codex", tier: "free" },
		});
		strictEqual(lunaOnly.roles.memory.resolution, "exact");
		strictEqual(lunaOnly.roles.memory.assigned?.modelId, "gpt-6-luna");
		strictEqual(lunaOnly.roles["panos-chat"].resolution, "same-family-fallback");
		strictEqual(lunaOnly.roles["panos-chat"].assigned?.modelId, "gpt-6-luna");
		strictEqual(lunaOnly.roles.architect.resolution, "same-family-fallback");
		strictEqual(lunaOnly.roles.architect.assigned?.modelId, "gpt-6-luna");
	});

	it("proposes another connected subscription instead of silently cross-routing when the family is absent", () => {
		const plan = resolveSubscriptionRoleMap({
			primary: {
				connectionId: "copilot-org",
				vendor: "copilot",
				runtimeId: "copilot-sdk",
				preferredFamily: "anthropic",
				// Organization disabled Anthropic models on this Copilot seat.
				reportedModels: ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"],
			},
			otherConnections: [{ connectionId: "claude-max", vendor: "claude", runtimeId: "anthropic-max", tier: "max-5x" }],
		});
		for (const roleDef of PANCODE_ROLE_DEFINITIONS) {
			const assignment = plan.roles[roleDef.id];
			strictEqual(assignment.resolution, "cross-subscription-proposal");
			strictEqual(assignment.assigned, null);
			strictEqual(assignment.proposal.connectionId, "claude-max");
			strictEqual(assignment.proposal.matchKind, "same-family-exact");
		}
		if (plan.roles["panos-chat"].resolution === "cross-subscription-proposal") {
			strictEqual(plan.roles["panos-chat"].proposal.modelId, "claude-opus-5-5");
		}
		if (plan.roles.architect.resolution === "cross-subscription-proposal") {
			strictEqual(plan.roles.architect.proposal.modelId, "claude-fable-5-2");
		}
	});

	it("proposes another family subscription when Copilot Free offers only auto selection", () => {
		const withCodex = resolveSubscriptionRoleMap({
			primary: { connectionId: "copilot-free", vendor: "copilot", runtimeId: "copilot-sdk", tier: "free" },
			otherConnections: [{ connectionId: "codex-plus", vendor: "codex", runtimeId: "openai-codex", tier: "plus" }],
		});
		strictEqual(withCodex.roles["panos-chat"].resolution, "cross-subscription-proposal");
		strictEqual(withCodex.roles["panos-chat"].assigned, null);
		if (withCodex.roles["panos-chat"].resolution === "cross-subscription-proposal") {
			strictEqual(withCodex.roles["panos-chat"].proposal.connectionId, "codex-plus");
			strictEqual(withCodex.roles["panos-chat"].proposal.modelId, "gpt-6.2-sol");
			strictEqual(withCodex.roles["panos-chat"].proposal.matchKind, "other-family-exact");
		}

		const standalone = resolveSubscriptionRoleMap({
			primary: { connectionId: "copilot-free", vendor: "copilot", runtimeId: "copilot-sdk", tier: "free" },
		});
		for (const roleDef of PANCODE_ROLE_DEFINITIONS) {
			strictEqual(standalone.roles[roleDef.id].resolution, "unassigned");
			strictEqual(standalone.roles[roleDef.id].assigned, null);
		}
	});

	it("records a same-seat alternative without silently switching families when no other subscription exists", () => {
		const plan = resolveSubscriptionRoleMap({
			primary: {
				connectionId: "copilot-org",
				vendor: "copilot",
				runtimeId: "copilot-sdk",
				preferredFamily: "anthropic",
				reportedModels: ["gpt-6-luna", "gemini-4-carbon", "gemini-4-neon"],
			},
		});
		const panos = plan.roles["panos-chat"];
		strictEqual(panos.resolution, "unassigned");
		strictEqual(panos.assigned, null);
		strictEqual(panos.sameSeatAlternative?.connectionId, "copilot-org");
		strictEqual(panos.sameSeatAlternative?.modelId, "gemini-4-neon");
		strictEqual(panos.sameSeatAlternative?.family, "google");
		const architect = plan.roles.architect;
		strictEqual(architect.resolution, "unassigned");
		strictEqual(architect.sameSeatAlternative?.modelId, "gemini-4-carbon");
	});

	it("keeps worker-only subscription runtimes off chat, memory, and compaction and proposes a chat connection", () => {
		const withChatPeer = resolveSubscriptionRoleMap({
			primary: { connectionId: "claude-sdk-seat", vendor: "claude", runtimeId: "claude-sdk", tier: "max-5x" },
			otherConnections: [{ connectionId: "codex-plus", vendor: "codex", runtimeId: "openai-codex", tier: "plus" }],
		});
		for (const chatRole of ["panos-chat", "memory", "portable-compaction"] as const) {
			const assignment = withChatPeer.roles[chatRole];
			strictEqual(assignment.resolution, "cross-subscription-proposal");
			strictEqual(assignment.assigned, null);
			strictEqual(assignment.proposal.connectionId, "codex-plus");
		}
		for (const fleetRole of ["critical-verdicts", "harness-mechanics", "workers", "architect"] as const) {
			const assignment = withChatPeer.roles[fleetRole];
			strictEqual(assignment.resolution, "exact");
			strictEqual(assignment.assigned.connectionId, "claude-sdk-seat");
		}

		const workerOnlyAlone = resolveSubscriptionRoleMap({
			primary: { connectionId: "codex-cli-seat", vendor: "codex", runtimeId: "codex-cli", tier: "pro" },
		});
		strictEqual(workerOnlyAlone.roles["panos-chat"].resolution, "unassigned");
		strictEqual(workerOnlyAlone.roles.memory.resolution, "unassigned");
		strictEqual(workerOnlyAlone.roles["portable-compaction"].resolution, "unassigned");
		strictEqual(workerOnlyAlone.roles.workers.resolution, "exact");
		strictEqual(workerOnlyAlone.roles.workers.assigned?.modelId, "gpt-6.1-terra");
	});

	it("gives Antigravity no Panos or fleet role and never proposes it for another connection", () => {
		const primaryAgy = resolveSubscriptionRoleMap({
			primary: {
				connectionId: "agy",
				vendor: "antigravity",
				tier: "ultra",
				reportedModels: ["gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen"],
			},
		});
		strictEqual(primaryAgy.acpPeerOnly, true);
		strictEqual(primaryAgy.acpPeerDelegation?.peerId, "antigravity");
		strictEqual(primaryAgy.acpPeerDelegation?.command, "agy");
		for (const roleDef of PANCODE_ROLE_DEFINITIONS) {
			const assignment = primaryAgy.roles[roleDef.id];
			strictEqual(assignment.resolution, "acp-peer-only");
			strictEqual(assignment.assigned, null);
		}

		const agyAsOther = resolveSubscriptionRoleMap({
			primary: { connectionId: "copilot-free", vendor: "copilot", runtimeId: "copilot-sdk", tier: "free" },
			otherConnections: [{ connectionId: "agy", vendor: "antigravity", tier: "ultra" }],
		});
		for (const roleDef of PANCODE_ROLE_DEFINITIONS) {
			strictEqual(agyAsOther.roles[roleDef.id].resolution, "unassigned");
			strictEqual(agyAsOther.roles[roleDef.id].assigned, null);
		}
	});

	it("prefers same-family proposals over other families regardless of connection order and handles Copilot Business admin-gated Fable", () => {
		const multiOther = resolveSubscriptionRoleMap({
			primary: {
				connectionId: "copilot-org",
				vendor: "copilot",
				runtimeId: "copilot-sdk",
				preferredFamily: "anthropic",
				reportedModels: ["auto", "grok-4.7", "kimi-k3"],
			},
			otherConnections: [
				{ connectionId: "codex-plus", vendor: "codex", runtimeId: "openai-codex", tier: "plus" },
				{ connectionId: "claude-max", vendor: "claude", runtimeId: "anthropic-max", tier: "max-20x" },
			],
		});
		strictEqual(multiOther.roles["panos-chat"].resolution, "cross-subscription-proposal");
		if (multiOther.roles["panos-chat"].resolution === "cross-subscription-proposal") {
			strictEqual(multiOther.roles["panos-chat"].proposal.connectionId, "claude-max");
			strictEqual(multiOther.roles["panos-chat"].proposal.matchKind, "same-family-exact");
		}

		// Closer fallback class beats a higher version number in a farther fallback class.
		const closerFallback = resolveSubscriptionRoleMap({
			primary: {
				connectionId: "copilot-free",
				vendor: "copilot",
				runtimeId: "copilot-sdk",
				preferredFamily: "anthropic",
				tier: "free",
			},
			otherConnections: [
				{ connectionId: "claude-haiku-only", vendor: "claude", reportedModels: ["claude-haiku-5-5"] },
				{ connectionId: "claude-opus-5", vendor: "claude", reportedModels: ["claude-opus-5"] },
			],
		});
		strictEqual(closerFallback.roles.architect.resolution, "cross-subscription-proposal");
		if (closerFallback.roles.architect.resolution === "cross-subscription-proposal") {
			strictEqual(closerFallback.roles.architect.proposal.connectionId, "claude-opus-5");
			strictEqual(closerFallback.roles.architect.proposal.modelId, "claude-opus-5");
		}

		const copilotBusinessDefault = resolveSubscriptionRoleMap({
			primary: {
				connectionId: "copilot-biz",
				vendor: "copilot",
				runtimeId: "copilot-sdk",
				tier: "business",
				preferredFamily: "anthropic",
			},
		});
		strictEqual(copilotBusinessDefault.roles["panos-chat"].resolution, "exact");
		strictEqual(copilotBusinessDefault.roles["panos-chat"].assigned?.modelId, "claude-opus-5.5");
		strictEqual(copilotBusinessDefault.roles.architect.resolution, "same-family-fallback");
		strictEqual(copilotBusinessDefault.roles.architect.assigned?.modelId, "claude-opus-5.5");

		const copilotBusinessAdminEnabled = resolveSubscriptionRoleMap({
			primary: {
				connectionId: "copilot-biz",
				vendor: "copilot",
				runtimeId: "copilot-sdk",
				tier: "business",
				preferredFamily: "anthropic",
				includeAdminOptInModels: true,
			},
		});
		strictEqual(copilotBusinessAdminEnabled.roles.architect.resolution, "exact");
		strictEqual(copilotBusinessAdminEnabled.roles.architect.assigned?.modelId, "claude-fable-5.2");

		const inferredOpenAi = resolveSubscriptionRoleMap({
			primary: {
				connectionId: "copilot-openai",
				vendor: "copilot",
				runtimeId: "copilot-sdk",
				reportedModels: ["auto", "gpt-6.2-sol-healthcare", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna", "gpt-6.2-astra"],
			},
		});
		strictEqual(inferredOpenAi.preferredFamily, "openai");
		strictEqual(inferredOpenAi.roles["panos-chat"].assigned?.modelId, "gpt-6.2-sol");
		strictEqual(inferredOpenAi.roles.architect.assigned?.modelId, "gpt-6.2-astra");
	});
});

describe("role map settings diff builder", () => {
	it("emits only the six existing leaves in applyControlValue order and passes validateSettings", () => {
		const current = settingsWithConnections([{ id: "codex-plus", runtime: "openai-codex", defaultModel: "gpt-6-luna" }]);
		current.fleet.profiles = {
			custom: { connection: "codex-plus", model: "gpt-6-luna", thinkingLevel: "low" },
			worker: { connection: "codex-plus", model: "gpt-6-luna", thinkingLevel: "medium" },
		};
		current.fleet.agentProfiles = { "my-custom-agent": "custom" };
		current.context.compaction.provider = "native";

		const plan = resolveSubscriptionRoleMap({
			primary: { connectionId: "codex-plus", vendor: "codex", runtimeId: "openai-codex", tier: "plus" },
		});
		const diff = buildRoleMapSettingsDiff(plan, current);
		strictEqual(diff.proposals.length, 0);
		strictEqual(diff.unassigned.length, 0);

		const paths = diff.changes.map((change) => change.path);
		for (const changePath of paths) ok(ALLOWED_DIFF_PATHS.has(changePath), `unexpected leaf ${changePath}`);
		ok(paths.indexOf("chat.connection") < paths.indexOf("chat.model"));
		ok(paths.indexOf("fleet.default.connection") < paths.indexOf("fleet.default.model"));
		ok(paths.indexOf("fleet.profiles") < paths.indexOf("fleet.agentProfiles"));
		ok(paths.indexOf("context.memory.connection") < paths.indexOf("context.memory.model"));
		ok(paths.includes("context.compaction.provider"));
		ok(paths.includes("context.compaction.model"));

		const applied = structuredClone(current);
		for (const change of diff.changes) {
			applyControlValue(applied, change.path, change.value, RUNTIME_FACTS);
		}
		deepStrictEqual(validateSettings(JSON.parse(JSON.stringify(applied))).issues, []);

		strictEqual(applied.chat.connection, "codex-plus");
		strictEqual(applied.chat.model, "gpt-6.2-sol");
		strictEqual(applied.fleet.default.connection, "codex-plus");
		strictEqual(applied.fleet.default.model, "gpt-6.1-terra");
		strictEqual(applied.fleet.profiles.custom?.model, "gpt-6-luna");
		strictEqual(applied.fleet.profiles.worker?.model, "gpt-6.1-terra");
		strictEqual(applied.fleet.profiles.worker?.thinkingLevel, "medium");
		strictEqual(applied.fleet.profiles.architect?.model, "gpt-6.2-astra");
		strictEqual(applied.fleet.profiles.critical?.model, "gpt-6.2-sol");
		strictEqual(applied.fleet.profiles.harness?.model, "gpt-6-luna");
		strictEqual(applied.fleet.agentProfiles["my-custom-agent"], "custom");
		strictEqual(applied.fleet.agentProfiles.architect, "architect");
		strictEqual(applied.fleet.agentProfiles.verifier, "worker");
		strictEqual(applied.fleet.agentProfiles.tester, "worker");
		strictEqual(applied.fleet.agentProfiles.reviewer, "worker");
		strictEqual(applied.fleet.agentProfiles.scout, "harness");
		strictEqual(applied.fleet.agentProfiles["context-bootstrap"], "harness");
		strictEqual(applied.fleet.agentProfiles.oracle, "critical");
		strictEqual(applied.context.memory.connection, "codex-plus");
		strictEqual(applied.context.memory.model, "gpt-6-luna");
		strictEqual(applied.context.compaction.provider, "off");
		strictEqual(applied.context.compaction.model, "codex-plus/gpt-6-luna");

		// Re-building the diff against the applied settings (even with reordered profile keys) is a no-op.
		const reordered = structuredClone(applied);
		reordered.fleet.profiles.worker = {
			model: "gpt-6.1-terra",
			thinkingLevel: "medium",
			connection: "codex-plus",
		};
		const idempotent = buildRoleMapSettingsDiff(plan, reordered);
		deepStrictEqual(idempotent.changes, []);
		deepStrictEqual(idempotent.patch, {});
	});

	it("re-emits model when switching connections even if the model id string is identical", () => {
		const current = settingsWithConnections([
			{ id: "old-codex", runtime: "openai-codex", defaultModel: "gpt-6.2-sol" },
			{ id: "new-codex", runtime: "openai-codex", defaultModel: "gpt-6-luna" },
		]);
		current.chat.connection = "old-codex";
		current.chat.model = "gpt-6.2-sol";
		current.fleet.default.connection = "old-codex";
		current.fleet.default.model = "gpt-6.1-terra";
		current.context.memory.connection = "old-codex";
		current.context.memory.model = "gpt-6-luna";

		const plan = resolveSubscriptionRoleMap({
			primary: { connectionId: "new-codex", vendor: "codex", runtimeId: "openai-codex", tier: "plus" },
		});
		const diff = buildRoleMapSettingsDiff(plan, current);
		const applied = structuredClone(current);
		for (const change of diff.changes) {
			applyControlValue(applied, change.path, change.value, RUNTIME_FACTS);
		}
		strictEqual(applied.chat.connection, "new-codex");
		strictEqual(applied.chat.model, "gpt-6.2-sol");
		strictEqual(applied.fleet.default.connection, "new-codex");
		strictEqual(applied.fleet.default.model, "gpt-6.1-terra");
		strictEqual(applied.context.memory.connection, "new-codex");
		strictEqual(applied.context.memory.model, "gpt-6-luna");
	});

	it("keeps cross-subscription proposals out of changes until explicitly accepted", () => {
		const current = settingsWithConnections([
			{ id: "copilot-org", runtime: "copilot-sdk", defaultModel: "gpt-6-luna" },
			{ id: "claude-max", runtime: "anthropic-max", defaultModel: "claude-opus-5-5" },
		]);
		const plan = resolveSubscriptionRoleMap({
			primary: {
				connectionId: "copilot-org",
				vendor: "copilot",
				runtimeId: "copilot-sdk",
				preferredFamily: "anthropic",
				reportedModels: ["gpt-6.2-sol", "gpt-6-luna"],
			},
			otherConnections: [{ connectionId: "claude-max", vendor: "claude", runtimeId: "anthropic-max", tier: "max-5x" }],
		});

		const unapproved = buildRoleMapSettingsDiff(plan, current);
		deepStrictEqual(unapproved.changes, []);
		deepStrictEqual(unapproved.patch, {});
		strictEqual(unapproved.proposals.length, PANCODE_ROLE_DEFINITIONS.length);
		ok(unapproved.proposals.every((entry) => entry.proposal.connectionId === "claude-max"));
		ok(unapproved.proposals.every((entry) => entry.changes.length > 0));

		const acceptedRoles: PanCodeRoleId[] = ["panos-chat", "architect"];
		const approved = buildRoleMapSettingsDiff(plan, current, { acceptedProposals: acceptedRoles });
		strictEqual(approved.proposals.length, PANCODE_ROLE_DEFINITIONS.length - acceptedRoles.length);
		const applied = structuredClone(current);
		for (const change of approved.changes) {
			applyControlValue(applied, change.path, change.value, RUNTIME_FACTS);
		}
		deepStrictEqual(validateSettings(JSON.parse(JSON.stringify(applied))).issues, []);
		strictEqual(applied.chat.connection, "claude-max");
		strictEqual(applied.chat.model, "claude-opus-5-5");
		strictEqual(applied.fleet.profiles.architect?.connection, "claude-max");
		strictEqual(applied.fleet.profiles.architect?.model, "claude-fable-5-2");
		strictEqual(applied.fleet.agentProfiles.architect, "architect");
		strictEqual(applied.context.memory.connection, null);

		// Applying a remaining proposal's preview after the active diff preserves already-applied fleet entries.
		const workerProposal = approved.proposals.find((entry) => entry.role === "workers");
		ok(workerProposal);
		for (const change of workerProposal.changes) {
			applyControlValue(applied, change.path, change.value, RUNTIME_FACTS);
		}
		deepStrictEqual(validateSettings(JSON.parse(JSON.stringify(applied))).issues, []);
		strictEqual(applied.fleet.profiles.architect?.model, "claude-fable-5-2");
		strictEqual(applied.fleet.profiles.worker?.model, "claude-sonnet-5-5");
		strictEqual(applied.fleet.agentProfiles.architect, "architect");
		strictEqual(applied.fleet.agentProfiles.verifier, "worker");
	});

	it("emits zero settings changes for Antigravity and returns ACP peer delegation guidance", () => {
		const current = settingsWithConnections([]);
		const plan = resolveSubscriptionRoleMap({
			primary: { connectionId: "agy", vendor: "antigravity", tier: "pro" },
		});
		const diff = buildRoleMapSettingsDiff(plan, current);
		deepStrictEqual(diff.changes, []);
		deepStrictEqual(diff.proposals, []);
		deepStrictEqual(diff.patch, {});
		strictEqual(diff.acpPeerDelegation?.peerId, "antigravity");
		strictEqual(diff.acpPeerDelegation?.command, "agy");
	});

	it("validates a mixed worker-only primary diff combined with operator-accepted chat proposals", () => {
		const current = settingsWithConnections([
			{ id: "claude-sdk-seat", runtime: "claude-sdk", defaultModel: "claude-sonnet-5-5" },
			{ id: "codex-plus", runtime: "openai-codex", defaultModel: "gpt-6-luna" },
		]);
		const plan = resolveSubscriptionRoleMap({
			primary: { connectionId: "claude-sdk-seat", vendor: "claude", runtimeId: "claude-sdk", tier: "max-5x" },
			otherConnections: [{ connectionId: "codex-plus", vendor: "codex", runtimeId: "openai-codex", tier: "plus" }],
		});
		const baseDiff = buildRoleMapSettingsDiff(plan, current);
		ok(!baseDiff.changes.some((change) => change.path.startsWith("chat.") || change.path.startsWith("context.")));
		strictEqual(baseDiff.proposals.length, 3);

		const mergedDiff = buildRoleMapSettingsDiff(plan, current, {
			acceptedProposals: ["panos-chat", "memory", "portable-compaction"],
		});
		strictEqual(mergedDiff.proposals.length, 0);
		const applied = structuredClone(current);
		for (const change of mergedDiff.changes) {
			applyControlValue(applied, change.path, change.value, RUNTIME_FACTS);
		}
		deepStrictEqual(validateSettings(JSON.parse(JSON.stringify(applied))).issues, []);
		strictEqual(applied.chat.connection, "codex-plus");
		strictEqual(applied.chat.model, "gpt-6.2-sol");
		strictEqual(applied.context.memory.connection, "codex-plus");
		strictEqual(applied.context.memory.model, "gpt-6-luna");
		strictEqual(applied.context.compaction.model, "codex-plus/gpt-6-luna");
		strictEqual(applied.fleet.default.connection, "claude-sdk-seat");
		strictEqual(applied.fleet.default.model, "claude-sonnet-5-5");
		strictEqual(applied.fleet.profiles.architect?.connection, "claude-sdk-seat");
		strictEqual(applied.fleet.profiles.architect?.model, "claude-fable-5-2");
	});
});
