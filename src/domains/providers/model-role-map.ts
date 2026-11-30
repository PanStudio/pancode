// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { PancodeSettings } from "../../core/config.js";
import type { ThinkingLevel } from "./types/capability-flags.js";

/** Date the shipped vendor subscription tables below were verified against public vendor documentation. */
export const SUBSCRIPTION_MODEL_INDEX_DATE = "2026-11-30";

export const SUBSCRIPTION_VENDORS = ["claude", "codex", "copilot", "antigravity"] as const;
export type SubscriptionVendor = (typeof SUBSCRIPTION_VENDORS)[number];

export const MODEL_FAMILIES = ["anthropic", "openai", "google"] as const;
export type ModelFamily = (typeof MODEL_FAMILIES)[number];

export const MODEL_CLASSES = ["haiku-class", "sonnet-class", "opus-class", "fable-class"] as const;
export type ModelClass = (typeof MODEL_CLASSES)[number];

/**
 * How a subscription tier grants access to a model:
 * - included: covered by the subscription's standard allowance.
 * - usage-credits: requires separate pay-as-you-go usage credits beyond the plan allowance.
 * - admin-opt-in: disabled by default until an organization or workspace administrator enables it.
 */
export type ModelAccessKind = "included" | "usage-credits" | "admin-opt-in";

export interface SubscriptionModelEntry {
	readonly id: string;
	readonly family: ModelFamily;
	/** One or more role classes this model satisfies natively (for example, Gemini 4 Neon serves both opus-class and sonnet-class). */
	readonly classes: readonly [ModelClass, ...ModelClass[]];
	/** Relative preference within the same family and class; higher wins. */
	readonly rank: number;
	readonly access: ModelAccessKind;
}

export interface SubscriptionTierSpec {
	readonly tier: string;
	readonly label: string;
	readonly models: ReadonlyArray<SubscriptionModelEntry>;
	readonly notes?: string;
}

export interface CliModelDiscoverySpec {
	readonly binary: string;
	/** Documented non-interactive CLI subcommand, or null when only an SDK or protocol RPC lists models. */
	readonly nonInteractiveCommand: string | null;
	readonly protocol: string;
	readonly notes: string;
}

export interface VendorSubscriptionIndex {
	readonly vendor: SubscriptionVendor;
	readonly displayName: string;
	readonly defaultFamily: ModelFamily;
	readonly multiFamily: boolean;
	readonly eligibility: "panos-and-fleet" | "acp-peer-only";
	readonly eligibilityNote: string;
	readonly cliModelDiscovery: CliModelDiscoverySpec;
	readonly sources: ReadonlyArray<string>;
	readonly tiers: Readonly<Record<string, SubscriptionTierSpec>>;
}

function modelEntry(
	id: string,
	family: ModelFamily,
	classes: readonly [ModelClass, ...ModelClass[]],
	rank: number,
	access: ModelAccessKind = "included",
): SubscriptionModelEntry {
	return { id, family, classes, rank, access };
}

function withAccess(
	entries: ReadonlyArray<SubscriptionModelEntry>,
	access: ModelAccessKind,
): ReadonlyArray<SubscriptionModelEntry> {
	return entries.map((entry) => ({ ...entry, access }));
}

// Claude subscription models verified 2026-11-30 against:
//   https://claude.com/pricing
//   https://platform.claude.com/docs/en/models/overview
//   https://code.claude.com/docs/en/model-config
//   https://support.claude.com/en/articles/11940350-claude-code-model-configuration
//   https://support.claude.com/en/articles/15424964-claude-fable-models-on-your-plan
// Claude Pro and Team Standard include Opus, Sonnet, and Haiku in plan limits; Fable models run on
// pay-as-you-go usage credits there. Max 5x, Max 20x (branded Ultra on claude.com/pricing), and Team
// Premium include Fable up to 50% of weekly limits. Enterprise bills at API rates and leaves Fable 5.2
// off by default until an administrator enables it.
const CLAUDE_FABLE_MODELS: ReadonlyArray<SubscriptionModelEntry> = [
	modelEntry("claude-fable-5-2", "anthropic", ["fable-class"], 5002),
	modelEntry("claude-fable-5-1", "anthropic", ["fable-class"], 5001),
	modelEntry("claude-fable-5", "anthropic", ["fable-class"], 5000),
];

const CLAUDE_CORE_MODELS: ReadonlyArray<SubscriptionModelEntry> = [
	modelEntry("claude-opus-5-5", "anthropic", ["opus-class"], 5005),
	modelEntry("claude-opus-5", "anthropic", ["opus-class"], 5000),
	modelEntry("claude-opus-4-8", "anthropic", ["opus-class"], 4008),
	modelEntry("claude-opus-4-7", "anthropic", ["opus-class"], 4007),
	modelEntry("claude-opus-4-6", "anthropic", ["opus-class"], 4006),
	modelEntry("claude-opus-4-5", "anthropic", ["opus-class"], 4005),
	modelEntry("claude-sonnet-5-5", "anthropic", ["sonnet-class"], 5005),
	modelEntry("claude-sonnet-5", "anthropic", ["sonnet-class"], 5000),
	modelEntry("claude-sonnet-4-6", "anthropic", ["sonnet-class"], 4006),
	modelEntry("claude-sonnet-4-5", "anthropic", ["sonnet-class"], 4005),
	modelEntry("claude-haiku-5-5", "anthropic", ["haiku-class"], 5005),
	modelEntry("claude-haiku-4-5", "anthropic", ["haiku-class"], 4005),
];

// ChatGPT and Codex subscription models verified 2026-11-30 against:
//   https://learn.chatgpt.com/docs/pricing
//   https://learn.chatgpt.com/docs/models
//   https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex
//   https://help.openai.com/en/articles/12003714-chatgpt-business-models-and-limits
//   https://help.openai.com/en/articles/11165333-chatgpt-enterprise-and-edu-models-and-limits
// GPT-5.5 retired from ChatGPT Codex sign-ins on 2026-10-14; GPT-5.4 and GPT-5.4-mini retired on
// 2026-08-31. Enterprise leaves GPT-6.2 Astra, GPT-6.2 Sol, and GPT-6 Astra off until admin opt-in.
const CODEX_ADMIN_GATED_ENTERPRISE: ReadonlyArray<SubscriptionModelEntry> = [
	modelEntry("gpt-6.2-astra", "openai", ["fable-class"], 6002),
	modelEntry("gpt-6-astra", "openai", ["fable-class"], 6000),
	modelEntry("gpt-6.2-sol", "openai", ["opus-class"], 6002),
];

const CODEX_BASELINE_PAID_MODELS: ReadonlyArray<SubscriptionModelEntry> = [
	modelEntry("gpt-6.1-sol", "openai", ["opus-class"], 6001),
	modelEntry("gpt-6-sol", "openai", ["opus-class"], 6000),
	modelEntry("gpt-5.6-sol", "openai", ["opus-class"], 5006),
	modelEntry("gpt-6.1-terra", "openai", ["sonnet-class"], 6001),
	modelEntry("gpt-5.6-terra", "openai", ["sonnet-class"], 5006),
	modelEntry("gpt-6-luna", "openai", ["haiku-class"], 6000),
	modelEntry("gpt-5.6-luna", "openai", ["haiku-class"], 5006),
];

const CODEX_FULL_PAID_MODELS: ReadonlyArray<SubscriptionModelEntry> = [
	...CODEX_ADMIN_GATED_ENTERPRISE,
	...CODEX_BASELINE_PAID_MODELS,
];

// GitHub Copilot subscription models verified 2026-11-30 against:
//   https://docs.github.com/en/copilot/get-started/plans
//   https://docs.github.com/en/copilot/reference/ai-models/supported-models
//   https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli/choose-a-model
// Copilot Free offers auto model selection only. Copilot Pro omits Opus, Fable, Sol, Astra, Neon,
// and Carbon. Business and Enterprise require administrator opt-in for Claude Fable models because
// Fable operates outside standard zero data retention unless separately approved.
const COPILOT_PRO_MODELS: ReadonlyArray<SubscriptionModelEntry> = [
	modelEntry("claude-sonnet-5.5", "anthropic", ["sonnet-class"], 5005),
	modelEntry("claude-sonnet-5", "anthropic", ["sonnet-class"], 5000),
	modelEntry("claude-sonnet-4.6", "anthropic", ["sonnet-class"], 4006),
	modelEntry("claude-haiku-5.5", "anthropic", ["haiku-class"], 5005),
	modelEntry("claude-haiku-4.5", "anthropic", ["haiku-class"], 4005),
	modelEntry("gpt-6.1-terra", "openai", ["sonnet-class"], 6001),
	modelEntry("gpt-5.3-codex", "openai", ["sonnet-class"], 5003),
	modelEntry("gpt-6-luna", "openai", ["haiku-class"], 6000),
	modelEntry("gpt-5.6-luna", "openai", ["haiku-class"], 5006),
	modelEntry("gemini-4-hydrogen", "google", ["haiku-class"], 4000),
	modelEntry("gemini-3.8-flash", "google", ["haiku-class"], 3008),
];

const COPILOT_FABLE_MODELS: ReadonlyArray<SubscriptionModelEntry> = [
	modelEntry("claude-fable-5.2", "anthropic", ["fable-class"], 5002),
	modelEntry("claude-fable-5.1", "anthropic", ["fable-class"], 5001),
	modelEntry("claude-fable-5", "anthropic", ["fable-class"], 5000),
];

const COPILOT_FRONTIER_NON_FABLE_MODELS: ReadonlyArray<SubscriptionModelEntry> = [
	modelEntry("claude-opus-5.5", "anthropic", ["opus-class"], 5005),
	modelEntry("claude-sonnet-5.5", "anthropic", ["sonnet-class"], 5005),
	modelEntry("claude-sonnet-5", "anthropic", ["sonnet-class"], 5000),
	modelEntry("claude-haiku-5.5", "anthropic", ["haiku-class"], 5005),
	modelEntry("claude-haiku-4.5", "anthropic", ["haiku-class"], 4005),
	modelEntry("gpt-6.2-astra", "openai", ["fable-class"], 6002),
	modelEntry("gpt-6-astra", "openai", ["fable-class"], 6000),
	modelEntry("gpt-6.2-sol", "openai", ["opus-class"], 6002),
	modelEntry("gpt-6.1-sol", "openai", ["opus-class"], 6001),
	modelEntry("gpt-6-sol", "openai", ["opus-class"], 6000),
	modelEntry("gpt-5.6-sol", "openai", ["opus-class"], 5006),
	modelEntry("gpt-6.1-terra", "openai", ["sonnet-class"], 6001),
	modelEntry("gpt-5.3-codex", "openai", ["sonnet-class"], 5003),
	modelEntry("gpt-6-luna", "openai", ["haiku-class"], 6000),
	modelEntry("gpt-5.6-luna", "openai", ["haiku-class"], 5006),
	modelEntry("gemini-4-carbon", "google", ["fable-class"], 4000),
	modelEntry("gemini-4-neon", "google", ["opus-class", "sonnet-class"], 4000),
	modelEntry("gemini-4-hydrogen", "google", ["haiku-class"], 4000),
	modelEntry("gemini-3.8-flash", "google", ["haiku-class"], 3008),
];

const COPILOT_PRO_PLUS_MODELS: ReadonlyArray<SubscriptionModelEntry> = [
	...COPILOT_FABLE_MODELS,
	modelEntry("claude-opus-4.8", "anthropic", ["opus-class"], 4008),
	modelEntry("claude-sonnet-4.6", "anthropic", ["sonnet-class"], 4006),
	...COPILOT_FRONTIER_NON_FABLE_MODELS,
];

const COPILOT_ORG_MODELS: ReadonlyArray<SubscriptionModelEntry> = [
	...withAccess(COPILOT_FABLE_MODELS, "admin-opt-in"),
	...COPILOT_FRONTIER_NON_FABLE_MODELS,
];

// Google Antigravity subscription models verified 2026-11-30 against:
//   https://antigravity.google/docs/plans
//   https://antigravity.google/docs/models
//   https://antigravity.google/docs/enterprise
//   https://antigravity.google/docs/cli/reference
// Gemini 4 Argon, Gemini 3.8 Flash, Claude 4.6, and GPT-OSS-120b leave Antigravity on 2026-11-30.
// Antigravity third-party harness access is expected to open on 2026-12-02, so PanCode keeps it
// restricted to existing ACP peer delegation (`agy acp`) and assigns it no Panos or fleet role.
const ANTIGRAVITY_FREE_MODELS: ReadonlyArray<SubscriptionModelEntry> = [
	modelEntry("gemini-4-hydrogen", "google", ["haiku-class"], 4000),
];

const ANTIGRAVITY_PAID_GEMINI_MODELS: ReadonlyArray<SubscriptionModelEntry> = [
	modelEntry("gemini-4-carbon", "google", ["fable-class"], 4000),
	modelEntry("gemini-4-neon", "google", ["opus-class", "sonnet-class"], 4000),
	modelEntry("gemini-4-hydrogen", "google", ["haiku-class"], 4000),
];

const ANTIGRAVITY_PARTNER_CLAUDE_MODELS: ReadonlyArray<SubscriptionModelEntry> = [
	modelEntry("claude-opus-5-5", "anthropic", ["opus-class"], 5005),
	modelEntry("claude-sonnet-5-5", "anthropic", ["sonnet-class"], 5005),
];

export const SUBSCRIPTION_MODEL_INDEX: Readonly<Record<SubscriptionVendor, VendorSubscriptionIndex>> = {
	claude: {
		vendor: "claude",
		displayName: "Claude (Anthropic)",
		defaultFamily: "anthropic",
		multiFamily: false,
		eligibility: "panos-and-fleet",
		eligibilityNote: "Eligible for Panos chat (on HTTP runtimes) and fleet worker profiles.",
		cliModelDiscovery: {
			binary: "claude",
			nonInteractiveCommand: null,
			protocol: "@anthropic-ai/claude-agent-sdk query().supportedModels() or ACP session/new",
			notes:
				"The claude CLI has no standalone list-models subcommand; initialization-only SDK query().supportedModels() lists account models without an inference turn.",
		},
		sources: [
			"https://claude.com/pricing",
			"https://platform.claude.com/docs/en/models/overview",
			"https://code.claude.com/docs/en/model-config",
			"https://support.claude.com/en/articles/11940350-claude-code-model-configuration",
			"https://support.claude.com/en/articles/15424964-claude-fable-models-on-your-plan",
		],
		tiers: {
			pro: {
				tier: "pro",
				label: "Claude Pro",
				models: [...withAccess(CLAUDE_FABLE_MODELS, "usage-credits"), ...CLAUDE_CORE_MODELS],
				notes: "Opus, Sonnet, and Haiku are included in plan limits; Fable models bill pay-as-you-go usage credits.",
			},
			"max-5x": {
				tier: "max-5x",
				label: "Claude Max (5x)",
				models: [...CLAUDE_FABLE_MODELS, ...CLAUDE_CORE_MODELS],
				notes: "Includes Fable (up to 50% of weekly limits), Opus, Sonnet, and Haiku.",
			},
			"max-20x": {
				tier: "max-20x",
				label: "Claude Max (20x / Ultra)",
				models: [...CLAUDE_FABLE_MODELS, ...CLAUDE_CORE_MODELS],
				notes:
					"Branded Ultra on claude.com/pricing (?plan=max_20x); includes Fable (up to 50% of weekly limits), Opus, Sonnet, and Haiku.",
			},
			"team-standard": {
				tier: "team-standard",
				label: "Claude Team (Standard seat)",
				models: [...withAccess(CLAUDE_FABLE_MODELS, "usage-credits"), ...CLAUDE_CORE_MODELS],
				notes:
					"Opus, Sonnet, and Haiku are included; Fable runs on usage credits and organization owners control enabled models.",
			},
			"team-premium": {
				tier: "team-premium",
				label: "Claude Team (Premium seat)",
				models: [...CLAUDE_FABLE_MODELS, ...CLAUDE_CORE_MODELS],
				notes: "Includes Fable (up to 50% of weekly limits), Opus, Sonnet, and Haiku subject to organization controls.",
			},
			enterprise: {
				tier: "enterprise",
				label: "Claude Enterprise",
				models: [...withAccess(CLAUDE_FABLE_MODELS, "admin-opt-in"), ...CLAUDE_CORE_MODELS],
				notes: "Usage bills at API rates or contract credits; Fable 5.2 stays off until an administrator enables it.",
			},
		},
	},
	codex: {
		vendor: "codex",
		displayName: "ChatGPT and Codex (OpenAI)",
		defaultFamily: "openai",
		multiFamily: false,
		eligibility: "panos-and-fleet",
		eligibilityNote: "Eligible for Panos chat (on HTTP runtimes) and fleet worker profiles.",
		cliModelDiscovery: {
			binary: "codex",
			nonInteractiveCommand: null,
			protocol: "codex app-server --listen stdio:// JSON-RPC model/list (or ACP session/new via codex-acp)",
			notes:
				"The codex CLI has no standalone list-models subcommand; codex app-server exposes model/list (note OpenAI docs caution that some provider configs return a bundled catalog rather than an entitlement check).",
		},
		sources: [
			"https://learn.chatgpt.com/docs/pricing",
			"https://learn.chatgpt.com/docs/models",
			"https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex",
			"https://help.openai.com/en/articles/12003714-chatgpt-business-models-and-limits",
			"https://help.openai.com/en/articles/11165333-chatgpt-enterprise-and-edu-models-and-limits",
			"https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server",
		],
		tiers: {
			free: {
				tier: "free",
				label: "ChatGPT Free",
				models: [modelEntry("gpt-6-luna", "openai", ["haiku-class"], 6000)],
				notes: "GPT-6 Luna only (subject to rollout).",
			},
			plus: {
				tier: "plus",
				label: "ChatGPT Plus",
				models: CODEX_FULL_PAID_MODELS,
				notes: "Includes GPT-6.2 Sol, GPT-6.1 Terra, GPT-6 Luna, and limited GPT-6.2/6 Astra allowance.",
			},
			pro: {
				tier: "pro",
				label: "ChatGPT Pro",
				models: CODEX_FULL_PAID_MODELS,
				notes: "Includes full Codex model lineup ($100, $200, and $500 tiers differ in allowance and Ultrafast speed).",
			},
			business: {
				tier: "business",
				label: "ChatGPT Business",
				models: CODEX_FULL_PAID_MODELS,
				notes:
					"Includes GPT-6.2 Astra, GPT-6.2 Sol, GPT-6.1 Sol, GPT-6.1 Terra, and GPT-6 Luna subject to workspace settings.",
			},
			enterprise: {
				tier: "enterprise",
				label: "ChatGPT Enterprise",
				models: [...withAccess(CODEX_ADMIN_GATED_ENTERPRISE, "admin-opt-in"), ...CODEX_BASELINE_PAID_MODELS],
				notes:
					"GPT-6.2 Astra, GPT-6.2 Sol, and GPT-6 Astra are off by default until a workspace administrator enables them.",
			},
		},
	},
	copilot: {
		vendor: "copilot",
		displayName: "GitHub Copilot",
		defaultFamily: "anthropic",
		multiFamily: true,
		eligibility: "panos-and-fleet",
		eligibilityNote: "Eligible for Panos chat and fleet worker profiles through the official Copilot SDK.",
		cliModelDiscovery: {
			binary: "copilot",
			nonInteractiveCommand: null,
			protocol: "@github/copilot-sdk client.listModels() (models.list RPC) or copilot --acp session/new",
			notes:
				"The copilot CLI has no standalone list-models subcommand; the official Copilot SDK client.listModels() queries enabled account models through the user's copilot login without PanCode reading tokens.",
		},
		sources: [
			"https://docs.github.com/en/copilot/get-started/plans",
			"https://docs.github.com/en/copilot/reference/ai-models/supported-models",
			"https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli/choose-a-model",
		],
		tiers: {
			free: {
				tier: "free",
				label: "Copilot Free",
				models: [],
				notes: "Auto model selection only; no fixed per-role model can be pinned on this tier.",
			},
			pro: {
				tier: "pro",
				label: "Copilot Pro",
				models: COPILOT_PRO_MODELS,
				notes:
					"Includes Sonnet, Haiku, GPT-6.1 Terra, GPT-6 Luna, and Gemini 4 Hydrogen; omits Opus, Fable, Sol, Astra, Neon, and Carbon.",
			},
			"pro-plus": {
				tier: "pro-plus",
				label: "Copilot Pro+",
				models: COPILOT_PRO_PLUS_MODELS,
				notes:
					"Includes full Anthropic (Fable, Opus, Sonnet, Haiku), OpenAI (Astra, Sol, Terra, Luna), and Gemini 4 lineups.",
			},
			max: {
				tier: "max",
				label: "Copilot Max",
				models: [...COPILOT_FABLE_MODELS, ...COPILOT_FRONTIER_NON_FABLE_MODELS],
				notes:
					"Includes current frontier Anthropic, OpenAI, and Gemini 4 lineups (omits legacy Claude Opus 4.8 and Sonnet 4.6).",
			},
			business: {
				tier: "business",
				label: "Copilot Business",
				models: COPILOT_ORG_MODELS,
				notes:
					"Includes Opus 5.5, Sonnet 5.5, Haiku 5.5, GPT-6.2 Astra/Sol, GPT-6.1 Terra, GPT-6 Luna, and Gemini 4; Fable requires admin opt-in.",
			},
			enterprise: {
				tier: "enterprise",
				label: "Copilot Enterprise",
				models: COPILOT_ORG_MODELS,
				notes:
					"Matches Business model eligibility with larger credit allowance and priority access; Fable requires admin opt-in.",
			},
		},
	},
	antigravity: {
		vendor: "antigravity",
		displayName: "Google Antigravity",
		defaultFamily: "google",
		multiFamily: true,
		eligibility: "acp-peer-only",
		eligibilityNote:
			"Antigravity receives no Panos or fleet role until third-party harness access opens (expected 2026-12-02); keep using the existing agy acp peer delegation.",
		cliModelDiscovery: {
			binary: "agy",
			nonInteractiveCommand: "agy models",
			protocol: "agy models CLI subcommand or agy acp session/new config options (category: model)",
			notes: "agy models prints the models available to the signed-in Antigravity CLI profile.",
		},
		sources: [
			"https://antigravity.google/docs/plans",
			"https://antigravity.google/docs/models",
			"https://antigravity.google/docs/enterprise",
			"https://antigravity.google/docs/cli/reference",
		],
		tiers: {
			free: {
				tier: "free",
				label: "Antigravity Free",
				models: ANTIGRAVITY_FREE_MODELS,
				notes: "Gemini 4 Hydrogen after the 2026-11-30 model removals; ACP peer delegation only.",
			},
			plus: {
				tier: "plus",
				label: "Google AI Plus",
				models: ANTIGRAVITY_FREE_MODELS,
				notes: "Same model eligibility as Free (Gemini 4 Hydrogen); ACP peer delegation only.",
			},
			pro: {
				tier: "pro",
				label: "Google AI Pro (paid)",
				models: [...ANTIGRAVITY_PAID_GEMINI_MODELS, ...ANTIGRAVITY_PARTNER_CLAUDE_MODELS],
				notes:
					"Paid Google AI Pro includes Gemini 4 Carbon, Neon, Hydrogen, plus Claude Opus 5.5 and Sonnet 5.5; ACP peer delegation only.",
			},
			ultra: {
				tier: "ultra",
				label: "Google AI Ultra",
				models: [...ANTIGRAVITY_PAID_GEMINI_MODELS, ...ANTIGRAVITY_PARTNER_CLAUDE_MODELS],
				notes: "Highest Antigravity quotas across Gemini 4 and partner Claude 5.5 models; ACP peer delegation only.",
			},
			enterprise: {
				tier: "enterprise",
				label: "Gemini Enterprise",
				models: [
					...ANTIGRAVITY_PAID_GEMINI_MODELS,
					modelEntry("gemini-3.1-pro-preview", "google", ["sonnet-class"], 3000.5),
					modelEntry("gemini-3.7-flash", "google", ["haiku-class"], 3007),
					modelEntry("gemini-3.6-flash", "google", ["haiku-class"], 3006),
					...withAccess(ANTIGRAVITY_PARTNER_CLAUDE_MODELS, "admin-opt-in"),
				],
				notes:
					"First-party Gemini models are enabled by default; partner Claude 5.5 models require admin opt-in. ACP peer delegation only.",
			},
		},
	},
};

export interface TierModelQueryOptions {
	includeUsageCreditModels?: boolean;
	includeAdminOptInModels?: boolean;
}

function tierSpecFor(vendor: SubscriptionVendor, tier: string): SubscriptionTierSpec | undefined {
	const key = tier.trim().toLowerCase();
	const tiers = SUBSCRIPTION_MODEL_INDEX[vendor].tiers;
	return Object.hasOwn(tiers, key) ? tiers[key] : undefined;
}

/** Models offered by a vendor subscription tier after applying billing and admin-gate filters. */
export function listTierModels(
	vendor: SubscriptionVendor,
	tier: string,
	options: TierModelQueryOptions = {},
): ReadonlyArray<SubscriptionModelEntry> {
	const spec = tierSpecFor(vendor, tier);
	if (!spec) return [];
	return spec.models.filter((entry) => {
		if (entry.access === "included") return true;
		if (entry.access === "usage-credits") return options.includeUsageCreditModels === true;
		return options.includeAdminOptInModels === true;
	});
}

const RUNTIME_TO_VENDOR: Readonly<Record<string, SubscriptionVendor>> = {
	"anthropic-max": "claude",
	"claude-sdk": "claude",
	"claude-code": "claude",
	"openai-codex": "codex",
	"codex-cli": "codex",
	"copilot-sdk": "copilot",
	antigravity: "antigravity",
};

/** Runtimes that PanCode admits only for worker dispatch, never for chat, memory, or compaction. */
const WORKER_ONLY_RUNTIMES: ReadonlySet<string> = new Set([
	"claude-code",
	"claude-sdk",
	"codex-cli",
	"opencode-cli",
	"pi-cli",
]);

/** Map a PanCode runtime id to its subscription vendor, or null for API-key and local runtimes. */
export function subscriptionVendorForRuntime(runtimeId: string): SubscriptionVendor | null {
	const key = runtimeId.trim().toLowerCase();
	return Object.hasOwn(RUNTIME_TO_VENDOR, key) ? (RUNTIME_TO_VENDOR[key] ?? null) : null;
}

export interface ClassifiedModel {
	readonly id: string;
	readonly family: ModelFamily;
	readonly classes: readonly [ModelClass, ...ModelClass[]];
	readonly rank: number;
}

const INDEXED_MODELS_BY_VENDOR: ReadonlyMap<SubscriptionVendor, ReadonlyMap<string, SubscriptionModelEntry>> = new Map(
	SUBSCRIPTION_VENDORS.map((vendor) => {
		const map = new Map<string, SubscriptionModelEntry>();
		for (const tierSpec of Object.values(SUBSCRIPTION_MODEL_INDEX[vendor].tiers)) {
			for (const entry of tierSpec.models) {
				const key = entry.id.toLowerCase();
				if (!map.has(key)) map.set(key, entry);
			}
		}
		return [vendor, map];
	}),
);

function parseVersionRank(majorText: string | undefined, minorText: string | undefined, hasSuffix: boolean): number {
	const major = Number(majorText ?? "0");
	const minor = Number(minorText ?? "0");
	if (!Number.isFinite(major) || !Number.isFinite(minor)) return 0;
	// Prefer base release ids over specialized suffixes (for example healthcare or fast preview) at the same version.
	return major * 1000 + minor - (hasSuffix ? 0.5 : 0);
}

const CLAUDE_LINE_CLASS: Readonly<Record<string, ModelClass>> = {
	fable: "fable-class",
	opus: "opus-class",
	sonnet: "sonnet-class",
	haiku: "haiku-class",
};

function classifyByPattern(rawId: string): ClassifiedModel | null {
	const stripped = rawId.trim();
	const rawLast = stripped.toLowerCase().split("/").at(-1) ?? "";
	if (!rawLast || rawLast === "auto" || rawLast === "default" || rawLast === "fusion") return null;

	// Claude Code appends bracket context-window tags such as `[1m]`; rank variants below the base id.
	const bracket = /^(.+)\[\d+[km]\]$/u.exec(rawLast);
	const lower = bracket?.[1] ?? rawLast;
	const hasBracketSuffix = bracket !== null;

	// Claude Code exposes bare aliases alongside concrete ids; rank aliases below concrete snapshots.
	if (Object.hasOwn(CLAUDE_LINE_CLASS, lower)) {
		const modelClass = CLAUDE_LINE_CLASS[lower];
		if (modelClass) return { id: stripped, family: "anthropic", classes: [modelClass], rank: hasBracketSuffix ? 0.5 : 1 };
	}

	const claude =
		/^claude-(fable|opus|sonnet|haiku)-(\d+)(?:[.-](\d{1,2})(?=$|[-.]))?(?:[-.]([\w.-]+))?$/u.exec(lower) ??
		/^claude-(\d+)(?:[.-](\d{1,2}))?-(opus|sonnet|haiku)(?:[-.]([\w.-]+))?$/u.exec(lower);
	if (claude) {
		const legacyOrder = claude[1] !== undefined && /^\d+$/u.test(claude[1]);
		const line = (legacyOrder ? claude[3] : claude[1]) ?? "";
		const rank = parseVersionRank(
			legacyOrder ? claude[1] : claude[2],
			legacyOrder ? claude[2] : claude[3],
			hasBracketSuffix || Boolean(claude[4]),
		);
		const modelClass = CLAUDE_LINE_CLASS[line] ?? "haiku-class";
		return { id: stripped, family: "anthropic", classes: [modelClass], rank };
	}

	const gpt = /^gpt-(\d+)(?:\.(\d{1,2})(?=$|[-.]))?-(astra|sol|terra|luna|codex|mini|nano)(?:[-.]([\w.-]+))?$/u.exec(
		lower,
	);
	if (gpt) {
		const line = gpt[3];
		const suffix = gpt[4];
		const rank = parseVersionRank(gpt[1], gpt[2], hasBracketSuffix || Boolean(suffix));
		const miniSuffix = suffix !== undefined && /(?:^|[-.])(mini|nano)(?:$|[-.])/u.test(suffix);
		const modelClass: ModelClass =
			line === "astra"
				? "fable-class"
				: line === "sol"
					? "opus-class"
					: line === "terra" || (line === "codex" && !miniSuffix)
						? "sonnet-class"
						: "haiku-class";
		return { id: stripped, family: "openai", classes: [modelClass], rank };
	}

	const gemini =
		/^gemini-(\d+)(?:\.(\d{1,2})(?=$|[-.]))?-(carbon|neon|argon|hydrogen|pro|flash)(?:[-.]([\w.-]+))?$/u.exec(lower);
	if (gemini) {
		const line = gemini[3];
		const rank = parseVersionRank(gemini[1], gemini[2], hasBracketSuffix || Boolean(gemini[4]));
		if (line === "neon") {
			return { id: stripped, family: "google", classes: ["opus-class", "sonnet-class"], rank };
		}
		const modelClass: ModelClass =
			line === "carbon" ? "fable-class" : line === "argon" || line === "pro" ? "sonnet-class" : "haiku-class";
		return { id: stripped, family: "google", classes: [modelClass], rank };
	}

	return null;
}

/**
 * Classify a wire model id into its family, role class labels, and relative rank.
 * Preserves the caller's exact `id` string so CLI-reported spellings stay intact on the wire.
 */
export function classifyModelId(modelId: string, vendor?: SubscriptionVendor): ClassifiedModel | null {
	const trimmed = modelId.trim();
	if (!trimmed) return null;
	const lower = trimmed.toLowerCase();
	if (vendor !== undefined) {
		const exact = INDEXED_MODELS_BY_VENDOR.get(vendor)?.get(lower);
		if (exact) return { id: trimmed, family: exact.family, classes: exact.classes, rank: exact.rank };
	}
	for (const table of INDEXED_MODELS_BY_VENDOR.values()) {
		const exact = table.get(lower);
		if (exact) return { id: trimmed, family: exact.family, classes: exact.classes, rank: exact.rank };
	}
	return classifyByPattern(trimmed);
}

export type PanCodeRoleId =
	| "panos-chat"
	| "critical-verdicts"
	| "harness-mechanics"
	| "memory"
	| "portable-compaction"
	| "workers"
	| "architect";

export interface PanCodeRoleDefinition {
	readonly id: PanCodeRoleId;
	readonly label: string;
	readonly desiredClass: ModelClass;
	/** Chat, memory, and compaction require an orchestrator-eligible HTTP runtime. */
	readonly requiresChatRuntime: boolean;
	/** Key under `fleet.profiles` populated for this role, when applicable. */
	readonly fleetProfileKey?: string;
	/** Built-in PanCode agent ids bound to `fleetProfileKey` under `fleet.agentProfiles`. */
	readonly agentIds: ReadonlyArray<string>;
}

/**
 * Role mapping across PanCode's chat loop, side surfaces, and all 16 built-in agents:
 * - opus-class: Panos main chat; critical verdicts and deep advisory/diagnostic roles (`oracle`, `debugger`).
 * - haiku-class: simple shadow agents, context bootstrap, wiki repair, memory, and portable compaction.
 * - sonnet-class: verifiers, testers, reviewers, and token-heavy workers (`fleet.default` + worker profile).
 * - fable-class: architect and serious long-horizon design work.
 */
export const PANCODE_ROLE_DEFINITIONS: ReadonlyArray<PanCodeRoleDefinition> = [
	{
		id: "panos-chat",
		label: "Panos main chat",
		desiredClass: "opus-class",
		requiresChatRuntime: true,
		agentIds: [],
	},
	{
		id: "critical-verdicts",
		label: "Critical safety and release verdicts",
		desiredClass: "opus-class",
		requiresChatRuntime: false,
		fleetProfileKey: "critical",
		agentIds: ["oracle", "debugger"],
	},
	{
		id: "harness-mechanics",
		label: "Shadow agents, context bootstrap, and harness mechanics",
		desiredClass: "haiku-class",
		requiresChatRuntime: false,
		fleetProfileKey: "harness",
		agentIds: ["scout", "provenance", "researcher", "world-knowledge", "context-bootstrap", "wiki-repair"],
	},
	{
		id: "memory",
		label: "Proactive memory",
		desiredClass: "haiku-class",
		requiresChatRuntime: true,
		agentIds: [],
	},
	{
		id: "portable-compaction",
		label: "Portable compaction",
		desiredClass: "haiku-class",
		requiresChatRuntime: true,
		agentIds: [],
	},
	{
		id: "workers",
		label: "Verifiers, testers, reviewers, and token-heavy workers",
		desiredClass: "sonnet-class",
		requiresChatRuntime: false,
		fleetProfileKey: "worker",
		agentIds: ["verifier", "tester", "reviewer", "coder", "documenter", "wiki-writer", "git-master"],
	},
	{
		id: "architect",
		label: "Architect and serious work",
		desiredClass: "fable-class",
		requiresChatRuntime: false,
		fleetProfileKey: "architect",
		agentIds: ["architect"],
	},
];

/**
 * Fallback class order within the same family when `desiredClass` is absent on the seat.
 * Stepping down is preferred for opus-class and fable-class so seats never silently jump into
 * higher-cost classes when a nearer tier exists; sonnet-class prefers opus-class before haiku-class
 * so verification and review retain quality.
 */
const SAME_FAMILY_FALLBACK_ORDER: Readonly<Record<ModelClass, ReadonlyArray<ModelClass>>> = {
	"fable-class": ["opus-class", "sonnet-class", "haiku-class"],
	"opus-class": ["sonnet-class", "fable-class", "haiku-class"],
	"sonnet-class": ["opus-class", "haiku-class", "fable-class"],
	"haiku-class": ["sonnet-class", "opus-class", "fable-class"],
};

export interface SubscriptionConnectionInput {
	/** Saved PanCode connection id in settings.yaml. */
	connectionId: string;
	vendor: SubscriptionVendor;
	/** PanCode runtime id (e.g. "copilot-sdk", "anthropic-max", "openai-codex", "claude-sdk"). */
	runtimeId?: string;
	/** Explicit override for whether this connection can serve chat, memory, and compaction. */
	chatEligible?: boolean;
	/** Subscription tier id in SUBSCRIPTION_MODEL_INDEX[vendor].tiers. */
	tier?: string;
	/**
	 * Model ids reported by the vendor's official CLI or SDK for the user's signed-in seat.
	 * When supplied, this list is authoritative over the static tier table.
	 */
	reportedModels?: ReadonlyArray<string>;
	/** Preferred model family on multi-family seats such as GitHub Copilot. */
	preferredFamily?: ModelFamily;
	/** Include models on this tier that bill separate usage credits (default false). */
	includeUsageCreditModels?: boolean;
	/** Include models on this tier that require organization admin opt-in (default false). */
	includeAdminOptInModels?: boolean;
}

export interface ResolveRoleMapInput {
	primary: SubscriptionConnectionInput;
	/** Other connected subscriptions that may be proposed (never silently routed) when the primary seat lacks the family. */
	otherConnections?: ReadonlyArray<SubscriptionConnectionInput>;
}

export interface AssignedRoleRoute {
	readonly connectionId: string;
	readonly vendor: SubscriptionVendor;
	readonly modelId: string;
	readonly family: ModelFamily;
	readonly assignedClass: ModelClass;
}

export interface CrossSubscriptionProposal {
	readonly connectionId: string;
	readonly vendor: SubscriptionVendor;
	readonly modelId: string;
	readonly family: ModelFamily;
	readonly assignedClass: ModelClass;
	readonly matchKind: "same-family-exact" | "same-family-fallback" | "other-family-exact" | "other-family-fallback";
	readonly reason: string;
}

export interface AntigravityPeerDelegationNote {
	readonly peerId: "antigravity";
	readonly command: "agy";
	readonly args: ReadonlyArray<string>;
	readonly reason: string;
}

export type RoleAssignment =
	| {
			readonly role: PanCodeRoleId;
			readonly desiredClass: ModelClass;
			readonly resolution: "exact";
			readonly assigned: AssignedRoleRoute;
			readonly reason: string;
	  }
	| {
			readonly role: PanCodeRoleId;
			readonly desiredClass: ModelClass;
			readonly resolution: "same-family-fallback";
			readonly assigned: AssignedRoleRoute;
			readonly reason: string;
	  }
	| {
			readonly role: PanCodeRoleId;
			readonly desiredClass: ModelClass;
			readonly resolution: "cross-subscription-proposal";
			readonly assigned: null;
			readonly proposal: CrossSubscriptionProposal;
			readonly reason: string;
	  }
	| {
			readonly role: PanCodeRoleId;
			readonly desiredClass: ModelClass;
			readonly resolution: "acp-peer-only";
			readonly assigned: null;
			readonly acpPeerId: "antigravity";
			readonly reason: string;
	  }
	| {
			readonly role: PanCodeRoleId;
			readonly desiredClass: ModelClass;
			readonly resolution: "unassigned";
			readonly assigned: null;
			readonly reason: string;
			/** When a multi-family primary seat lacks the requested family and no other subscription can help. */
			readonly sameSeatAlternative?: AssignedRoleRoute;
	  };

export interface SubscriptionRoleMap {
	readonly indexDate: string;
	readonly primaryConnectionId: string;
	readonly primaryVendor: SubscriptionVendor;
	readonly primaryTier?: string;
	readonly preferredFamily: ModelFamily;
	readonly inventorySource: "cli-reported" | "tier-index" | "none";
	readonly acpPeerOnly: boolean;
	readonly acpPeerDelegation?: AntigravityPeerDelegationNote;
	readonly roles: Readonly<Record<PanCodeRoleId, RoleAssignment>>;
}

interface PreparedConnection {
	readonly input: SubscriptionConnectionInput;
	readonly chatEligible: boolean;
	readonly models: ReadonlyArray<ClassifiedModel>;
	readonly inventorySource: "cli-reported" | "tier-index" | "none";
}

function isChatEligible(input: SubscriptionConnectionInput): boolean {
	if (SUBSCRIPTION_MODEL_INDEX[input.vendor].eligibility === "acp-peer-only") return false;
	if (input.chatEligible !== undefined) return input.chatEligible;
	if (input.runtimeId !== undefined && WORKER_ONLY_RUNTIMES.has(input.runtimeId.trim().toLowerCase())) return false;
	return true;
}

function prepareConnection(input: SubscriptionConnectionInput): PreparedConnection {
	const chatEligible = isChatEligible(input);
	if (input.reportedModels !== undefined) {
		const seen = new Set<string>();
		const models: ClassifiedModel[] = [];
		for (const rawId of input.reportedModels) {
			const classified = classifyModelId(rawId, input.vendor);
			if (!classified) continue;
			const key = classified.id.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			models.push(classified);
		}
		return { input, chatEligible, models, inventorySource: "cli-reported" };
	}
	if (input.tier !== undefined && tierSpecFor(input.vendor, input.tier) !== undefined) {
		const entries = listTierModels(input.vendor, input.tier, {
			...(input.includeUsageCreditModels !== undefined
				? { includeUsageCreditModels: input.includeUsageCreditModels }
				: {}),
			...(input.includeAdminOptInModels !== undefined ? { includeAdminOptInModels: input.includeAdminOptInModels } : {}),
		});
		return {
			input,
			chatEligible,
			models: entries.map((entry) => ({
				id: entry.id,
				family: entry.family,
				classes: entry.classes,
				rank: entry.rank,
			})),
			inventorySource: "tier-index",
		};
	}
	return { input, chatEligible, models: [], inventorySource: "none" };
}

function resolvePreferredFamily(prepared: PreparedConnection): ModelFamily {
	if (prepared.input.preferredFamily !== undefined) return prepared.input.preferredFamily;
	const vendorSpec = SUBSCRIPTION_MODEL_INDEX[prepared.input.vendor];
	if (!vendorSpec.multiFamily) return vendorSpec.defaultFamily;
	for (const family of MODEL_FAMILIES) {
		if (prepared.models.some((model) => model.family === family)) return family;
	}
	return vendorSpec.defaultFamily;
}

function bestModelForClass(
	models: ReadonlyArray<ClassifiedModel>,
	family: ModelFamily,
	targetClass: ModelClass,
): ClassifiedModel | null {
	let best: ClassifiedModel | null = null;
	for (const model of models) {
		if (model.family !== family || !model.classes.includes(targetClass)) continue;
		if (best === null || model.rank > best.rank) best = model;
	}
	return best;
}

function selectInFamily(
	models: ReadonlyArray<ClassifiedModel>,
	family: ModelFamily,
	desiredClass: ModelClass,
): { model: ClassifiedModel; assignedClass: ModelClass; fallbackStep: number } | null {
	const exact = bestModelForClass(models, family, desiredClass);
	if (exact !== null) return { model: exact, assignedClass: desiredClass, fallbackStep: 0 };
	const order = SAME_FAMILY_FALLBACK_ORDER[desiredClass];
	for (let index = 0; index < order.length; index += 1) {
		const fallbackClass = order[index];
		if (!fallbackClass) continue;
		const candidate = bestModelForClass(models, family, fallbackClass);
		if (candidate !== null) return { model: candidate, assignedClass: fallbackClass, fallbackStep: index + 1 };
	}
	return null;
}

function pickCrossSubscriptionProposal(
	role: PanCodeRoleDefinition,
	preferredFamily: ModelFamily,
	others: ReadonlyArray<PreparedConnection>,
): CrossSubscriptionProposal | null {
	const eligible = others.filter(
		(candidate) =>
			SUBSCRIPTION_MODEL_INDEX[candidate.input.vendor].eligibility === "panos-and-fleet" &&
			(!role.requiresChatRuntime || candidate.chatEligible),
	);

	// Prefer same-family over other-family, then closer fallback class, then higher version rank within the same family.
	let best: { sameFamily: boolean; fallbackStep: number; rank: number; proposal: CrossSubscriptionProposal } | null =
		null;
	for (const candidate of eligible) {
		const familiesToCheck: ReadonlyArray<ModelFamily> = [
			preferredFamily,
			...MODEL_FAMILIES.filter((family) => family !== preferredFamily),
		];
		for (const family of familiesToCheck) {
			const match = selectInFamily(candidate.models, family, role.desiredClass);
			if (!match) continue;
			const sameFamily = family === preferredFamily;
			const exact = match.fallbackStep === 0;
			const matchKind: CrossSubscriptionProposal["matchKind"] = sameFamily
				? exact
					? "same-family-exact"
					: "same-family-fallback"
				: exact
					? "other-family-exact"
					: "other-family-fallback";
			const proposal: CrossSubscriptionProposal = {
				connectionId: candidate.input.connectionId,
				vendor: candidate.input.vendor,
				modelId: match.model.id,
				family,
				assignedClass: match.assignedClass,
				matchKind,
				reason: `Propose ${candidate.input.connectionId}/${match.model.id} (${family} ${match.assignedClass}) from connected ${candidate.input.vendor} subscription for explicit operator approval.`,
			};
			const beatsBest =
				best === null ||
				(sameFamily && !best.sameFamily) ||
				(sameFamily === best.sameFamily &&
					(match.fallbackStep < best.fallbackStep ||
						(match.fallbackStep === best.fallbackStep && family === best.proposal.family && match.model.rank > best.rank)));
			if (beatsBest) {
				best = { sameFamily, fallbackStep: match.fallbackStep, rank: match.model.rank, proposal };
			}
			// Within one candidate connection, stop checking other families once preferredFamily matches.
			if (sameFamily) break;
		}
	}
	return best?.proposal ?? null;
}

function sameSeatOtherFamilyAlternative(
	primary: PreparedConnection,
	preferredFamily: ModelFamily,
	role: PanCodeRoleDefinition,
): AssignedRoleRoute | undefined {
	if (role.requiresChatRuntime && !primary.chatEligible) return undefined;
	let best: { fallbackStep: number; route: AssignedRoleRoute } | undefined;
	for (const family of MODEL_FAMILIES) {
		if (family === preferredFamily) continue;
		const match = selectInFamily(primary.models, family, role.desiredClass);
		if (!match) continue;
		if (best === undefined || match.fallbackStep < best.fallbackStep) {
			best = {
				fallbackStep: match.fallbackStep,
				route: {
					connectionId: primary.input.connectionId,
					vendor: primary.input.vendor,
					modelId: match.model.id,
					family,
					assignedClass: match.assignedClass,
				},
			};
		}
	}
	return best?.route;
}

/**
 * Pure subscription-to-role resolver.
 *
 * Assigns each PanCode role to the best matching model of the preferred family on the primary
 * connection, falls back to the next best model of that same family on the same seat, and when
 * that seat cannot cover the role, proposes a model from another connected subscription without
 * ever creating a silent cross-account route. Antigravity receives no Panos or fleet role.
 */
export function resolveSubscriptionRoleMap(input: ResolveRoleMapInput): SubscriptionRoleMap {
	const primary = prepareConnection(input.primary);
	const vendorSpec = SUBSCRIPTION_MODEL_INDEX[input.primary.vendor];
	const preferredFamily = resolvePreferredFamily(primary);

	if (vendorSpec.eligibility === "acp-peer-only") {
		const delegation: AntigravityPeerDelegationNote = {
			peerId: "antigravity",
			command: "agy",
			args: ["acp", "--gemini-dir", "~/.gemini", "--app-data-dir", "antigravity-cli"],
			reason: vendorSpec.eligibilityNote,
		};
		const roles = Object.fromEntries(
			PANCODE_ROLE_DEFINITIONS.map((role): [PanCodeRoleId, RoleAssignment] => [
				role.id,
				{
					role: role.id,
					desiredClass: role.desiredClass,
					resolution: "acp-peer-only",
					assigned: null,
					acpPeerId: "antigravity",
					reason: vendorSpec.eligibilityNote,
				},
			]),
		) as Record<PanCodeRoleId, RoleAssignment>;
		return {
			indexDate: SUBSCRIPTION_MODEL_INDEX_DATE,
			primaryConnectionId: input.primary.connectionId,
			primaryVendor: input.primary.vendor,
			...(input.primary.tier !== undefined ? { primaryTier: input.primary.tier } : {}),
			preferredFamily,
			inventorySource: primary.inventorySource,
			acpPeerOnly: true,
			acpPeerDelegation: delegation,
			roles,
		};
	}

	const others = (input.otherConnections ?? [])
		.filter((candidate) => candidate.connectionId !== input.primary.connectionId)
		.map(prepareConnection);

	const roles = {} as Record<PanCodeRoleId, RoleAssignment>;
	for (const role of PANCODE_ROLE_DEFINITIONS) {
		const runtimeBlocked = role.requiresChatRuntime && !primary.chatEligible;
		if (!runtimeBlocked) {
			const match = selectInFamily(primary.models, preferredFamily, role.desiredClass);
			if (match) {
				const assigned: AssignedRoleRoute = {
					connectionId: primary.input.connectionId,
					vendor: primary.input.vendor,
					modelId: match.model.id,
					family: preferredFamily,
					assignedClass: match.assignedClass,
				};
				roles[role.id] =
					match.fallbackStep === 0
						? {
								role: role.id,
								desiredClass: role.desiredClass,
								resolution: "exact",
								assigned,
								reason: `Matched ${preferredFamily} ${role.desiredClass} model ${match.model.id} on ${primary.input.connectionId}.`,
							}
						: {
								role: role.id,
								desiredClass: role.desiredClass,
								resolution: "same-family-fallback",
								assigned,
								reason: `Seat ${primary.input.connectionId} offers no ${preferredFamily} ${role.desiredClass} model; fell back to same-family ${match.assignedClass} model ${match.model.id}.`,
							};
				continue;
			}
		}

		const proposal = pickCrossSubscriptionProposal(role, preferredFamily, others);
		if (proposal) {
			const why = runtimeBlocked
				? `Connection ${primary.input.connectionId} (${primary.input.runtimeId ?? primary.input.vendor}) is worker-only and cannot serve ${role.label.toLowerCase()}.`
				: `Seat ${primary.input.connectionId} offers no ${preferredFamily} model for ${role.label.toLowerCase()}.`;
			roles[role.id] = {
				role: role.id,
				desiredClass: role.desiredClass,
				resolution: "cross-subscription-proposal",
				assigned: null,
				proposal,
				reason: `${why} ${proposal.reason}`,
			};
			continue;
		}

		const alternative = sameSeatOtherFamilyAlternative(primary, preferredFamily, role);
		const reason = runtimeBlocked
			? `Connection ${primary.input.connectionId} (${primary.input.runtimeId ?? primary.input.vendor}) is worker-only and no chat-eligible connected subscription was supplied.`
			: primary.inventorySource === "none"
				? `No subscription tier or CLI-reported model list was supplied for ${primary.input.connectionId}.`
				: `Seat ${primary.input.connectionId} offers no ${preferredFamily} model for ${role.label.toLowerCase()} and no other connected subscription can cover it.`;
		roles[role.id] = {
			role: role.id,
			desiredClass: role.desiredClass,
			resolution: "unassigned",
			assigned: null,
			reason,
			...(alternative !== undefined ? { sameSeatAlternative: alternative } : {}),
		};
	}

	return {
		indexDate: SUBSCRIPTION_MODEL_INDEX_DATE,
		primaryConnectionId: input.primary.connectionId,
		primaryVendor: input.primary.vendor,
		...(input.primary.tier !== undefined ? { primaryTier: input.primary.tier } : {}),
		preferredFamily,
		inventorySource: primary.inventorySource,
		acpPeerOnly: false,
		roles,
	};
}

/** Existing settings leaves only; this module never introduces new settings keys. */
export type RoleMapSettingsLeafPath =
	| "chat.connection"
	| "chat.model"
	| "fleet.default.connection"
	| "fleet.default.model"
	| "fleet.profiles"
	| "fleet.agentProfiles"
	| "context.memory.connection"
	| "context.memory.model"
	| "context.compaction.provider"
	| "context.compaction.model";

export type RoleMapSettingsSnapshot = Pick<PancodeSettings, "chat" | "fleet" | "context">;

export interface SettingsLeafChange {
	readonly path: RoleMapSettingsLeafPath;
	/** Control text value ready for `applyControlValue` and `configure_pancode`. */
	readonly value: string;
	readonly before: unknown;
	readonly after: unknown;
	readonly preview: string;
}

export interface CrossSubscriptionDiffProposal {
	readonly role: PanCodeRoleId;
	readonly proposal: CrossSubscriptionProposal;
	/** Exact leaf edits that would be added if the operator explicitly accepts this proposal. */
	readonly changes: ReadonlyArray<SettingsLeafChange>;
}

export interface RoleMapSettingsDiff {
	/** Ordered leaf edits safe for step-by-step approval and apply (connections before models, profiles before agentProfiles). */
	readonly changes: ReadonlyArray<SettingsLeafChange>;
	/** Unapproved cross-subscription proposals kept out of `changes` so no cross-account route applies silently. */
	readonly proposals: ReadonlyArray<CrossSubscriptionDiffProposal>;
	/** Roles that remained unassigned with no eligible route. */
	readonly unassigned: ReadonlyArray<{ readonly role: PanCodeRoleId; readonly reason: string }>;
	readonly acpPeerDelegation?: AntigravityPeerDelegationNote;
	/** Partial patch covering only the six existing leaves touched by `changes`. */
	readonly patch: {
		chat?: { connection: string; model: string };
		fleet?: {
			default?: { connection: string; model: string };
			profiles?: PancodeSettings["fleet"]["profiles"];
			agentProfiles?: PancodeSettings["fleet"]["agentProfiles"];
		};
		context?: {
			memory?: { connection: string; model: string };
			compaction?: { provider?: "off"; model: string };
		};
	};
}

export interface BuildRoleMapDiffOptions {
	/** Cross-subscription role proposals the operator explicitly approved for inclusion in `changes`. */
	acceptedProposals?: ReadonlyArray<PanCodeRoleId>;
}

function formatPreviewValue(value: unknown): string {
	if (value === undefined || value === null) return "(automatic)";
	return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function makeChange(path: RoleMapSettingsLeafPath, before: unknown, after: unknown, value: string): SettingsLeafChange {
	return {
		path,
		value,
		before,
		after,
		preview: `${path}: ${formatPreviewValue(before)} -> ${formatPreviewValue(after)}`,
	};
}

function effectiveRouteForRole(
	assignment: RoleAssignment,
	accepted: ReadonlySet<PanCodeRoleId>,
): { connectionId: string; modelId: string } | null {
	if (assignment.assigned !== null) {
		return { connectionId: assignment.assigned.connectionId, modelId: assignment.assigned.modelId };
	}
	if (assignment.resolution === "cross-subscription-proposal" && accepted.has(assignment.role)) {
		return { connectionId: assignment.proposal.connectionId, modelId: assignment.proposal.modelId };
	}
	return null;
}

function buildChangesForRoutes(
	routes: Readonly<Partial<Record<PanCodeRoleId, { connectionId: string; modelId: string }>>>,
	current: RoleMapSettingsSnapshot,
): { changes: SettingsLeafChange[]; patch: RoleMapSettingsDiff["patch"] } {
	const changes: SettingsLeafChange[] = [];
	const patch: RoleMapSettingsDiff["patch"] = {};

	const chatRoute = routes["panos-chat"];
	if (chatRoute) {
		const connectionChanged = current.chat.connection !== chatRoute.connectionId;
		// Changing a route's connection clears its saved model in applyControlValue, so re-emit model whenever connection moves.
		if (connectionChanged) {
			changes.push(makeChange("chat.connection", current.chat.connection, chatRoute.connectionId, chatRoute.connectionId));
		}
		if (connectionChanged || current.chat.model !== chatRoute.modelId) {
			changes.push(makeChange("chat.model", current.chat.model, chatRoute.modelId, chatRoute.modelId));
			patch.chat = { connection: chatRoute.connectionId, model: chatRoute.modelId };
		}
	}

	const workerRoute = routes.workers;
	if (workerRoute) {
		const connectionChanged = current.fleet.default.connection !== workerRoute.connectionId;
		if (connectionChanged) {
			changes.push(
				makeChange(
					"fleet.default.connection",
					current.fleet.default.connection,
					workerRoute.connectionId,
					workerRoute.connectionId,
				),
			);
		}
		if (connectionChanged || current.fleet.default.model !== workerRoute.modelId) {
			changes.push(
				makeChange("fleet.default.model", current.fleet.default.model, workerRoute.modelId, workerRoute.modelId),
			);
			patch.fleet = { ...patch.fleet, default: { connection: workerRoute.connectionId, model: workerRoute.modelId } };
		}
	}

	const nextProfiles: PancodeSettings["fleet"]["profiles"] = structuredClone(current.fleet.profiles);
	const nextAgentProfiles: PancodeSettings["fleet"]["agentProfiles"] = { ...current.fleet.agentProfiles };
	let profilesChanged = false;
	let agentsChanged = false;
	for (const roleDef of PANCODE_ROLE_DEFINITIONS) {
		if (!roleDef.fleetProfileKey) continue;
		const route = routes[roleDef.id];
		if (!route) continue;
		const existing = nextProfiles[roleDef.fleetProfileKey];
		const thinkingLevel: ThinkingLevel = existing?.thinkingLevel ?? "off";
		if (
			existing?.connection !== route.connectionId ||
			existing?.model !== route.modelId ||
			existing?.thinkingLevel !== thinkingLevel
		) {
			nextProfiles[roleDef.fleetProfileKey] = {
				connection: route.connectionId,
				model: route.modelId,
				thinkingLevel,
				...(existing?.node !== undefined ? { node: existing.node } : {}),
			};
			profilesChanged = true;
		}
		for (const agentId of roleDef.agentIds) {
			if (nextAgentProfiles[agentId] !== roleDef.fleetProfileKey) {
				nextAgentProfiles[agentId] = roleDef.fleetProfileKey;
				agentsChanged = true;
			}
		}
	}
	// Profiles always precede agentProfiles because applyControlValue rejects bindings to missing profiles.
	if (profilesChanged) {
		changes.push(makeChange("fleet.profiles", current.fleet.profiles, nextProfiles, JSON.stringify(nextProfiles)));
		patch.fleet = { ...patch.fleet, profiles: nextProfiles };
	}
	if (agentsChanged) {
		changes.push(
			makeChange("fleet.agentProfiles", current.fleet.agentProfiles, nextAgentProfiles, JSON.stringify(nextAgentProfiles)),
		);
		patch.fleet = { ...patch.fleet, agentProfiles: nextAgentProfiles };
	}

	const memoryRoute = routes.memory;
	if (memoryRoute) {
		const connectionChanged = current.context.memory.connection !== memoryRoute.connectionId;
		if (connectionChanged) {
			changes.push(
				makeChange(
					"context.memory.connection",
					current.context.memory.connection,
					memoryRoute.connectionId,
					memoryRoute.connectionId,
				),
			);
		}
		if (connectionChanged || current.context.memory.model !== memoryRoute.modelId) {
			changes.push(
				makeChange("context.memory.model", current.context.memory.model, memoryRoute.modelId, memoryRoute.modelId),
			);
			patch.context = {
				...patch.context,
				memory: { connection: memoryRoute.connectionId, model: memoryRoute.modelId },
			};
		}
	}

	const compactionRoute = routes["portable-compaction"];
	if (compactionRoute) {
		const modelRef = `${compactionRoute.connectionId}/${compactionRoute.modelId}`;
		const providerChanged = current.context.compaction.provider === "native";
		const modelChanged = current.context.compaction.model !== modelRef;
		if (providerChanged) {
			changes.push(makeChange("context.compaction.provider", current.context.compaction.provider, "off", "off"));
		}
		if (modelChanged) {
			changes.push(makeChange("context.compaction.model", current.context.compaction.model, modelRef, modelRef));
		}
		if (providerChanged || modelChanged) {
			patch.context = {
				...patch.context,
				compaction: {
					...(providerChanged ? { provider: "off" as const } : {}),
					model: modelRef,
				},
			};
		}
	}

	return { changes, patch };
}

function applyPatchToSnapshot(
	current: RoleMapSettingsSnapshot,
	patch: RoleMapSettingsDiff["patch"],
): RoleMapSettingsSnapshot {
	const next = structuredClone(current);
	if (patch.chat) {
		next.chat.connection = patch.chat.connection;
		next.chat.model = patch.chat.model;
	}
	if (patch.fleet?.default) {
		next.fleet.default.connection = patch.fleet.default.connection;
		next.fleet.default.model = patch.fleet.default.model;
	}
	if (patch.fleet?.profiles) next.fleet.profiles = structuredClone(patch.fleet.profiles);
	if (patch.fleet?.agentProfiles) next.fleet.agentProfiles = { ...patch.fleet.agentProfiles };
	if (patch.context?.memory) {
		next.context.memory.connection = patch.context.memory.connection;
		next.context.memory.model = patch.context.memory.model;
	}
	if (patch.context?.compaction) {
		if (patch.context.compaction.provider !== undefined) {
			next.context.compaction.provider = patch.context.compaction.provider;
		}
		next.context.compaction.model = patch.context.compaction.model;
	}
	return next;
}

/**
 * Convert a resolved subscription role map into ordered edits against PanCode's existing settings
 * leaves (`chat`, `fleet.default`, `fleet.profiles`, `fleet.agentProfiles`, `context.memory`, and
 * `context.compaction`). Unaccepted cross-subscription proposals are returned separately so they
 * can be presented for explicit operator approval without ever creating a silent cross-account route.
 */
export function buildRoleMapSettingsDiff(
	plan: SubscriptionRoleMap,
	currentSettings: RoleMapSettingsSnapshot,
	options: BuildRoleMapDiffOptions = {},
): RoleMapSettingsDiff {
	if (plan.acpPeerOnly) {
		return {
			changes: [],
			proposals: [],
			unassigned: [],
			...(plan.acpPeerDelegation !== undefined ? { acpPeerDelegation: plan.acpPeerDelegation } : {}),
			patch: {},
		};
	}

	const accepted = new Set<PanCodeRoleId>(options.acceptedProposals ?? []);
	const activeRoutes: Partial<Record<PanCodeRoleId, { connectionId: string; modelId: string }>> = {};
	const pendingProposals: Array<{ role: PanCodeRoleId; proposal: CrossSubscriptionProposal }> = [];
	const unassigned: Array<{ role: PanCodeRoleId; reason: string }> = [];

	for (const roleDef of PANCODE_ROLE_DEFINITIONS) {
		const assignment = plan.roles[roleDef.id];
		const route = effectiveRouteForRole(assignment, accepted);
		if (route) {
			activeRoutes[roleDef.id] = route;
			continue;
		}
		if (assignment.resolution === "cross-subscription-proposal") {
			pendingProposals.push({ role: roleDef.id, proposal: assignment.proposal });
			continue;
		}
		if (assignment.resolution === "unassigned") {
			unassigned.push({ role: roleDef.id, reason: assignment.reason });
		}
	}

	const { changes, patch } = buildChangesForRoutes(activeRoutes, currentSettings);
	const afterActive = changes.length > 0 ? applyPatchToSnapshot(currentSettings, patch) : currentSettings;
	const proposals: CrossSubscriptionDiffProposal[] = pendingProposals.map(({ role, proposal }) => ({
		role,
		proposal,
		changes: buildChangesForRoutes(
			{ [role]: { connectionId: proposal.connectionId, modelId: proposal.modelId } },
			afterActive,
		).changes,
	}));
	return {
		changes,
		proposals,
		unassigned,
		patch,
	};
}
