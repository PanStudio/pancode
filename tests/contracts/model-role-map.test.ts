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
	type CrossSubscriptionProposal,
	classifyModelId,
	listTierModels,
	PANCODE_ROLE_DEFINITIONS,
	type PanCodeRoleId,
	type RoleAssignment,
	type RoleMapSettingsLeafPath,
	resolveSubscriptionRoleMap,
	type SettingsLeafChange,
	SUBSCRIPTION_MODEL_INDEX,
	SUBSCRIPTION_MODEL_INDEX_DATE,
	SUBSCRIPTION_VENDORS,
	type SubscriptionConnectionInput,
	type SubscriptionRoleMap,
	type SubscriptionVendor,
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
		deepStrictEqual(PANCODE_ROLE_DEFINITIONS.flatMap((role) => role.agentIds).sort(), builtinAgents);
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
	it("emits only the six existing leaves in applyControlValue order, validates, and stays idempotent", () => {
		const current = settingsWithConnections([{ id: "codex-plus", runtime: "openai-codex", defaultModel: "gpt-6-luna" }]);
		current.fleet.profiles = {
			custom: { connection: "codex-plus", model: "gpt-6-luna", thinkingLevel: "low" },
			worker: { connection: "codex-plus", model: "gpt-6-luna", thinkingLevel: "medium" },
		};
		current.fleet.agentProfiles = { "my-custom-agent": "custom" };
		current.context.compaction.provider = "native";

		const plan = resolveSubscriptionRoleMap({ primary: CODEX_PLUS });
		const diff = buildRoleMapSettingsDiff(plan, current);
		strictEqual(diff.proposals.length, 0);
		strictEqual(diff.unassigned.length, 0);

		const paths = diff.changes.map((change) => change.path);
		for (const changePath of paths) ok(ALLOWED_DIFF_PATHS.has(changePath), `unexpected leaf ${changePath}`);
		ok(paths.indexOf("chat.connection") < paths.indexOf("chat.model"));
		ok(paths.indexOf("fleet.default.connection") < paths.indexOf("fleet.default.model"));
		ok(paths.indexOf("fleet.profiles") < paths.indexOf("fleet.agentProfiles"));
		ok(paths.indexOf("context.memory.connection") < paths.indexOf("context.memory.model"));
		ok(paths.includes("context.compaction.provider") && paths.includes("context.compaction.model"));

		const applied = applyAndValidate(current, diff.changes);
		strictEqual(`${applied.chat.connection}/${applied.chat.model}`, "codex-plus/gpt-6.2-sol");
		strictEqual(`${applied.fleet.default.connection}/${applied.fleet.default.model}`, "codex-plus/gpt-6.1-terra");
		strictEqual(applied.fleet.profiles.custom?.model, "gpt-6-luna");
		strictEqual(applied.fleet.profiles.worker?.model, "gpt-6.1-terra");
		strictEqual(applied.fleet.profiles.worker?.thinkingLevel, "medium");
		strictEqual(applied.fleet.profiles.architect?.model, "gpt-6.2-astra");
		strictEqual(applied.fleet.profiles.critical?.model, "gpt-6.2-sol");
		strictEqual(applied.fleet.profiles.harness?.model, "gpt-6-luna");
		for (const [agent, profile] of [
			["my-custom-agent", "custom"],
			["architect", "architect"],
			["verifier", "worker"],
			["tester", "worker"],
			["reviewer", "worker"],
			["scout", "harness"],
			["context-bootstrap", "harness"],
			["oracle", "critical"],
		] as const) {
			strictEqual(applied.fleet.agentProfiles[agent], profile);
		}
		strictEqual(`${applied.context.memory.connection}/${applied.context.memory.model}`, "codex-plus/gpt-6-luna");
		strictEqual(applied.context.compaction.provider, "off");
		strictEqual(applied.context.compaction.model, "codex-plus/gpt-6-luna");

		// Re-building the diff against applied settings (including reordered profile keys) is a no-op.
		const reordered = structuredClone(applied);
		reordered.fleet.profiles.worker = { model: "gpt-6.1-terra", thinkingLevel: "medium", connection: "codex-plus" };
		const idempotent = buildRoleMapSettingsDiff(plan, reordered);
		deepStrictEqual(idempotent.changes, []);
		deepStrictEqual(idempotent.patch, {});
	});

	it("re-emits model when switching connections even if the model id string is identical", () => {
		const current = settingsWithConnections([
			{ id: "old-codex", runtime: "openai-codex", defaultModel: "gpt-6.2-sol" },
			{ id: "new-codex", runtime: "openai-codex", defaultModel: "gpt-6-luna" },
		]);
		Object.assign(current.chat, { connection: "old-codex", model: "gpt-6.2-sol" });
		Object.assign(current.fleet.default, { connection: "old-codex", model: "gpt-6.1-terra" });
		Object.assign(current.context.memory, { connection: "old-codex", model: "gpt-6-luna" });

		const plan = resolveSubscriptionRoleMap({ primary: { ...CODEX_PLUS, connectionId: "new-codex" } });
		const applied = applyAndValidate(current, buildRoleMapSettingsDiff(plan, current).changes);
		strictEqual(`${applied.chat.connection}/${applied.chat.model}`, "new-codex/gpt-6.2-sol");
		strictEqual(`${applied.fleet.default.connection}/${applied.fleet.default.model}`, "new-codex/gpt-6.1-terra");
		strictEqual(`${applied.context.memory.connection}/${applied.context.memory.model}`, "new-codex/gpt-6-luna");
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
		strictEqual(`${applied.chat.connection}/${applied.chat.model}`, "claude-max/claude-opus-5-5");
		strictEqual(
			`${applied.fleet.profiles.architect?.connection}/${applied.fleet.profiles.architect?.model}`,
			"claude-max/claude-fable-5-2",
		);
		strictEqual(applied.fleet.agentProfiles.architect, "architect");
		strictEqual(applied.context.memory.connection, null);

		const workerProposal = approved.proposals.find((entry) => entry.role === "workers");
		ok(workerProposal);
		const afterWorker = applyAndValidate(applied, workerProposal.changes);
		strictEqual(afterWorker.fleet.profiles.architect?.model, "claude-fable-5-2");
		strictEqual(afterWorker.fleet.profiles.worker?.model, "claude-sonnet-5-5");
		strictEqual(afterWorker.fleet.agentProfiles.architect, "architect");
		strictEqual(afterWorker.fleet.agentProfiles.verifier, "worker");
	});

	it("binds only Antigravity's workspace-edit workers to its own profile and validates mixed worker-only primary plus accepted chat proposals", () => {
		const agyCurrent = settingsWithConnections([
			{ id: "agy", runtime: "antigravity" },
			{ id: "cop", runtime: "copilot-sdk", defaultModel: "claude-sonnet-5.5" },
		]);
		agyCurrent.fleet.profiles = { worker: { connection: "cop", model: "claude-sonnet-5.5", thinkingLevel: "off" } };
		agyCurrent.fleet.agentProfiles = { verifier: "worker", reviewer: "worker" };
		const agyDiff = buildRoleMapSettingsDiff(
			resolveSubscriptionRoleMap({ primary: seat("agy", "antigravity", { reportedModels: ["gemini-4-neon"] }) }),
			agyCurrent,
		);
		deepStrictEqual(
			agyDiff.changes.map((change) => change.path),
			["fleet.profiles", "fleet.agentProfiles"],
		);
		const agyApplied = applyAndValidate(agyCurrent, agyDiff.changes);
		deepStrictEqual(agyApplied.fleet.profiles.agy, { connection: "agy", model: "gemini-4-neon", thinkingLevel: "off" });
		deepStrictEqual(agyApplied.fleet.agentProfiles, {
			verifier: "worker",
			reviewer: "worker",
			tester: "agy",
			coder: "agy",
			documenter: "agy",
			"wiki-writer": "agy",
			"git-master": "agy",
		});
		strictEqual(agyApplied.fleet.default.connection, null);
		strictEqual(agyApplied.chat.connection, null);

		const current = settingsWithConnections([
			{ id: "claude-sdk-seat", runtime: "claude-sdk", defaultModel: "claude-sonnet-5-5" },
			{ id: "codex-plus", runtime: "openai-codex", defaultModel: "gpt-6-luna" },
		]);
		const plan = resolveSubscriptionRoleMap({
			primary: seat("claude-sdk-seat", "claude", { runtimeId: "claude-sdk", tier: "max-5x" }),
			otherConnections: [CODEX_PLUS],
		});
		const baseDiff = buildRoleMapSettingsDiff(plan, current);
		ok(!baseDiff.changes.some((change) => change.path.startsWith("chat.") || change.path.startsWith("context.")));
		strictEqual(baseDiff.proposals.length, 3);

		const mergedDiff = buildRoleMapSettingsDiff(plan, current, {
			acceptedProposals: ["panos-chat", "memory", "portable-compaction"],
		});
		strictEqual(mergedDiff.proposals.length, 0);
		const applied = applyAndValidate(current, mergedDiff.changes);
		strictEqual(`${applied.chat.connection}/${applied.chat.model}`, "codex-plus/gpt-6.2-sol");
		strictEqual(`${applied.context.memory.connection}/${applied.context.memory.model}`, "codex-plus/gpt-6-luna");
		strictEqual(applied.context.compaction.model, "codex-plus/gpt-6-luna");
		strictEqual(
			`${applied.fleet.default.connection}/${applied.fleet.default.model}`,
			"claude-sdk-seat/claude-sonnet-5-5",
		);
		strictEqual(
			`${applied.fleet.profiles.architect?.connection}/${applied.fleet.profiles.architect?.model}`,
			"claude-sdk-seat/claude-fable-5-2",
		);
	});
});
