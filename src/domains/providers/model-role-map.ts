// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shipped vendor subscription model inventory.
 *
 * Supplies the known model catalog per vendor subscription tier (when a live CLI/SDK listing has not run yet),
 * maps runtime ids to subscription vendors, and classifies subscription model ids into family, `ModelTier`, product
 * line and relative version rank for `route-defaults.ts`.
 */

import type { ModelTier } from "../../core/model-tier.js";

// The shipped vendor subscription tables below were verified against public vendor documentation on 2026-12-02.

export const SUBSCRIPTION_VENDORS = ["claude", "codex", "copilot", "antigravity"] as const;
export type SubscriptionVendor = (typeof SUBSCRIPTION_VENDORS)[number];

const MODEL_FAMILIES = ["anthropic", "openai", "google"] as const;
export type ModelFamily = (typeof MODEL_FAMILIES)[number];

/**
 * How a subscription tier grants access to a model:
 * - included: covered by the subscription's standard allowance.
 * - usage-credits: requires separate pay-as-you-go usage credits beyond the plan allowance.
 * - admin-opt-in: disabled by default until an organization or workspace administrator enables it.
 */
type ModelAccessKind = "included" | "usage-credits" | "admin-opt-in";

export interface ClassifiedModel {
	readonly id: string;
	readonly family: ModelFamily;
	readonly tier: ModelTier;
	readonly line: string;
	readonly rank: number;
}

export interface SubscriptionModelEntry extends ClassifiedModel {
	readonly access: ModelAccessKind;
}

interface SubscriptionTierSpec {
	readonly tier: string;
	readonly label: string;
	readonly models: ReadonlyArray<SubscriptionModelEntry>;
	readonly notes?: string;
}

interface CliModelDiscoverySpec {
	readonly binary: string;
	/** Documented non-interactive CLI subcommand, or null when only an SDK or protocol RPC lists models. */
	readonly nonInteractiveCommand: string | null;
	readonly protocol: string;
	readonly notes: string;
}

interface VendorSubscriptionIndex {
	readonly vendor: SubscriptionVendor;
	readonly displayName: string;
	readonly defaultFamily: ModelFamily;
	readonly multiFamily: boolean;
	/**
	 * `fleet-workers`: the vendor's own agent loop runs over ACP (Antigravity), so the connection serves only fleet
	 * workers whose recipes edit the workspace, never Panos chat, side roles or verification agents.
	 */
	readonly eligibility: "panos-and-fleet" | "fleet-workers";
	readonly eligibilityNote: string;
	readonly cliModelDiscovery: CliModelDiscoverySpec;
	readonly sources: ReadonlyArray<string>;
	readonly tiers: Readonly<Record<string, SubscriptionTierSpec>>;
}

const CLAUDE_LINE_TIER: Readonly<Record<string, ModelTier>> = {
	fable: "frontier",
	opus: "frontier",
	sonnet: "standard",
	haiku: "small",
};

const GPT_LINE_TIER: Readonly<Record<string, ModelTier>> = {
	astra: "frontier",
	sol: "frontier",
	terra: "standard",
	codex: "standard",
	luna: "small",
	mini: "small",
	nano: "small",
};

const GEMINI_LINE_TIER: Readonly<Record<string, ModelTier>> = {
	carbon: "frontier",
	neon: "frontier",
	argon: "standard",
	pro: "standard",
	hydrogen: "small",
	flash: "small",
	helium: "small",
};

/**
 * The product-line vocabulary each family's id grammar admits, read from the tier tables above so a new line is one
 * table row and no id regex names a checkpoint (#66). Live discovery supplies the ids; this only classifies them.
 */
function lineAlternation(table: Readonly<Record<string, ModelTier>>, exclude: ReadonlyArray<string> = []): string {
	return Object.keys(table)
		.filter((line) => !exclude.includes(line))
		.join("|");
}

const CLAUDE_LINES = lineAlternation(CLAUDE_LINE_TIER);
const CLAUDE_LEGACY_LINES = lineAlternation(CLAUDE_LINE_TIER, ["fable"]);
const CLAUDE_ID = new RegExp(`^claude-(${CLAUDE_LINES})-(\\d+)(?:[.-](\\d{1,2})(?=$|[-.]))?(?:[-.]([\\w.-]+))?$`, "u");
const CLAUDE_LEGACY_ID = new RegExp(
	`^claude-(\\d+)(?:[.-](\\d{1,2}))?-(${CLAUDE_LEGACY_LINES})(?:[-.]([\\w.-]+))?$`,
	"u",
);
const GPT_ID = new RegExp(
	`^gpt-(\\d+)(?:\\.(\\d{1,2})(?=$|[-.]))?-(${lineAlternation(GPT_LINE_TIER)})(?:[-.]([\\w.-]+))?$`,
	"u",
);
const GEMINI_LINES = lineAlternation(GEMINI_LINE_TIER);
const GEMINI_ID = new RegExp(`^gemini-(\\d+)(?:\\.(\\d{1,2})(?=$|[-.]))?-(${GEMINI_LINES})(?:[-.]([\\w.-]+))?$`, "u");
const GEMINI_VERSIONLESS_ID = new RegExp(`^gemini-(${GEMINI_LINES})(?:[-.]([\\w.-]+))?$`, "u");

function parseVersionRank(majorText: string | undefined, minorText: string | undefined, hasSuffix: boolean): number {
	const major = Number(majorText ?? "0");
	const minor = Number(minorText ?? "0");
	if (!Number.isFinite(major) || !Number.isFinite(minor)) return 0;
	// Prefer base release ids over specialized suffixes (for example healthcare or fast preview) at the same version.
	return major * 1000 + minor - (hasSuffix ? 0.5 : 0);
}

/**
 * Classify a wire model id into its family, `ModelTier`, product line and relative rank.
 * Preserves the caller's exact `id` string so CLI-reported spellings stay intact on the wire.
 */
export function classifyModelId(modelId: string, _vendor?: SubscriptionVendor): ClassifiedModel | null {
	const stripped = modelId.trim();
	const rawLast = stripped.toLowerCase().split("/").at(-1) ?? "";
	if (!rawLast || rawLast === "auto" || rawLast === "default" || rawLast === "fusion") return null;

	// Claude Code appends bracket context-window tags such as `[1m]`; rank variants below the base id.
	const bracket = /^(.+)\[\d+[km]\]$/u.exec(rawLast);
	const lower = bracket?.[1] ?? rawLast;
	const hasBracketSuffix = bracket !== null;

	// Claude Code exposes bare aliases alongside concrete ids; rank aliases below concrete snapshots.
	if (Object.hasOwn(CLAUDE_LINE_TIER, lower)) {
		const tier = CLAUDE_LINE_TIER[lower];
		if (tier) return { id: stripped, family: "anthropic", tier, line: lower, rank: hasBracketSuffix ? 0.5 : 1 };
	}

	const claude = CLAUDE_ID.exec(lower) ?? CLAUDE_LEGACY_ID.exec(lower);
	if (claude) {
		const legacy = claude[1] !== undefined && /^\d+$/u.test(claude[1]);
		const line = (legacy ? claude[3] : claude[1]) ?? "";
		const rank = parseVersionRank(
			legacy ? claude[1] : claude[2],
			legacy ? claude[2] : claude[3],
			hasBracketSuffix || Boolean(claude[4]),
		);
		return { id: stripped, family: "anthropic", tier: CLAUDE_LINE_TIER[line] ?? "small", line, rank };
	}

	const gpt = GPT_ID.exec(lower);
	if (gpt) {
		const rawLine = gpt[3] ?? "";
		const suffix = gpt[4];
		const miniCodex = rawLine === "codex" && suffix !== undefined && /(?:^|[-.])(mini|nano)(?:$|[-.])/u.test(suffix);
		const line = miniCodex ? "mini" : rawLine;
		return {
			id: stripped,
			family: "openai",
			tier: GPT_LINE_TIER[line] ?? "small",
			line,
			rank: parseVersionRank(gpt[1], gpt[2], hasBracketSuffix || Boolean(suffix)),
		};
	}

	const gemini = GEMINI_ID.exec(lower);
	if (gemini) {
		const line = gemini[3] ?? "";
		return {
			id: stripped,
			family: "google",
			tier: GEMINI_LINE_TIER[line] ?? "small",
			line,
			rank: parseVersionRank(gemini[1], gemini[2], hasBracketSuffix || Boolean(gemini[4])),
		};
	}

	const geminiVersionless = GEMINI_VERSIONLESS_ID.exec(lower);
	if (geminiVersionless) {
		const line = geminiVersionless[1] ?? "";
		return {
			id: stripped,
			family: "google",
			tier: GEMINI_LINE_TIER[line] ?? "small",
			line,
			rank: hasBracketSuffix || geminiVersionless[2] !== undefined ? 0.5 : 1,
		};
	}

	return null;
}

function tierModels(ids: string, access: ModelAccessKind = "included"): ReadonlyArray<SubscriptionModelEntry> {
	return ids
		.trim()
		.split(/\s+/u)
		.filter(Boolean)
		.map((id) => {
			const classified = classifyModelId(id);
			if (!classified) throw new Error(`Unclassifiable shipped subscription model id: ${id}`);
			return { ...classified, access };
		});
}

function tierTable(
	rows: ReadonlyArray<
		readonly [tier: string, label: string, models: ReadonlyArray<SubscriptionModelEntry>, notes?: string]
	>,
): Readonly<Record<string, SubscriptionTierSpec>> {
	return Object.fromEntries(
		rows.map(([tier, label, models, notes]) => [
			tier,
			{ tier, label, models, ...(notes !== undefined ? { notes } : {}) },
		]),
	);
}

// Claude: https://claude.com/pricing, https://platform.claude.com/docs/en/models/overview,
// https://code.claude.com/docs/en/model-config, https://support.claude.com/en/articles/11940350-claude-code-model-configuration,
// https://support.claude.com/en/articles/15424964-claude-fable-models-on-your-plan (verified 2026-12-02).
const CLAUDE_FABLE_IDS = "claude-fable-5-2 claude-fable-5-1 claude-fable-5";
const CLAUDE_CORE_MODELS = tierModels(
	"claude-opus-5-5 claude-opus-5 claude-opus-4-8 claude-opus-4-7 claude-opus-4-6 claude-opus-4-5 " +
		"claude-sonnet-5-5 claude-sonnet-5 claude-sonnet-4-6 claude-haiku-5-5 claude-haiku-4-5",
);
const CLAUDE_CREDIT_MODELS = [...tierModels(CLAUDE_FABLE_IDS, "usage-credits"), ...CLAUDE_CORE_MODELS];
const CLAUDE_FULL_MODELS = [...tierModels(CLAUDE_FABLE_IDS), ...CLAUDE_CORE_MODELS];

// ChatGPT and Codex: https://learn.chatgpt.com/docs/pricing, https://learn.chatgpt.com/docs/models,
// https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex,
// https://help.openai.com/en/articles/12003714-chatgpt-business-models-and-limits,
// https://help.openai.com/en/articles/11165333-chatgpt-enterprise-and-edu-models-and-limits (verified 2026-12-02).
const CODEX_GATED_IDS = "gpt-6.2-astra gpt-6-astra gpt-6.2-sol gpt-6.1-sol gpt-6-luna";
const CODEX_BASELINE_MODELS = tierModels("gpt-6-sol gpt-5.6-sol gpt-6.1-terra gpt-5.6-terra gpt-5.6-luna");
const CODEX_FULL_PAID_MODELS = [...tierModels(CODEX_GATED_IDS), ...CODEX_BASELINE_MODELS];

// GitHub Copilot: https://docs.github.com/en/copilot/get-started/plans,
// https://docs.github.com/en/copilot/reference/ai-models/supported-models,
// https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli/choose-a-model (verified 2026-12-02).
const COPILOT_PRO_MODELS = tierModels(
	"claude-sonnet-5.5 claude-sonnet-5 claude-sonnet-4.6 claude-haiku-5.5 claude-haiku-4.5 " +
		"gpt-6.1-terra gpt-5.3-codex gpt-6-luna gpt-5.6-luna gemini-4-hydrogen gemini-3.8-flash gemini-helium",
);
const COPILOT_FABLE_IDS = "claude-fable-5.2 claude-fable-5.1 claude-fable-5";
const COPILOT_FRONTIER_NON_FABLE_MODELS = tierModels(
	"claude-opus-5.5 claude-sonnet-5.5 claude-sonnet-5 claude-haiku-5.5 claude-haiku-4.5 " +
		"gpt-6.2-astra gpt-6-astra gpt-6.2-sol gpt-6.1-sol gpt-6-sol gpt-5.6-sol " +
		"gpt-6.1-terra gpt-5.3-codex gpt-6-luna gpt-5.6-luna " +
		"gemini-4-carbon gemini-4-neon gemini-4-argon gemini-4-hydrogen gemini-3.8-flash gemini-helium",
);
const COPILOT_ORG_MODELS = [...tierModels(COPILOT_FABLE_IDS, "admin-opt-in"), ...COPILOT_FRONTIER_NON_FABLE_MODELS];

// Google Antigravity: https://antigravity.google/docs/plans, https://antigravity.google/docs/models,
// https://antigravity.google/docs/enterprise, https://antigravity.google/docs/cli/reference (verified 2026-12-02).
const ANTIGRAVITY_FREE_MODELS = tierModels("gemini-4-hydrogen");
const ANTIGRAVITY_PAID_GEMINI_MODELS = tierModels("gemini-4-carbon gemini-4-neon gemini-4-hydrogen");
const ANTIGRAVITY_PARTNER_CLAUDE_IDS = "claude-opus-5-5 claude-sonnet-5-5";
const ANTIGRAVITY_PAID_MODELS = [...ANTIGRAVITY_PAID_GEMINI_MODELS, ...tierModels(ANTIGRAVITY_PARTNER_CLAUDE_IDS)];

export const SUBSCRIPTION_MODEL_INDEX: Readonly<Record<SubscriptionVendor, VendorSubscriptionIndex>> = {
	claude: {
		vendor: "claude",
		displayName: "Claude (Anthropic)",
		defaultFamily: "anthropic",
		multiFamily: false,
		eligibility: "panos-and-fleet",
		eligibilityNote: "Eligible for Panos chat (on HTTP runtimes) and preset worker slots.",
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
		tiers: tierTable([
			[
				"pro",
				"Claude Pro",
				CLAUDE_CREDIT_MODELS,
				"Opus, Sonnet, and Haiku are included in plan limits; Fable models bill pay-as-you-go usage credits.",
			],
			[
				"max-5x",
				"Claude Max (5x)",
				CLAUDE_FULL_MODELS,
				"Includes Fable (up to 50% of weekly limits), Opus, Sonnet, and Haiku.",
			],
			[
				"max-20x",
				"Claude Max (20x / Ultra)",
				CLAUDE_FULL_MODELS,
				"Branded Ultra on claude.com/pricing (?plan=max_20x); includes Fable (up to 50% of weekly limits), Opus, Sonnet, and Haiku.",
			],
			[
				"team-standard",
				"Claude Team (Standard seat)",
				CLAUDE_CREDIT_MODELS,
				"Opus, Sonnet, and Haiku are included; Fable runs on usage credits and organization owners control enabled models.",
			],
			[
				"team-premium",
				"Claude Team (Premium seat)",
				CLAUDE_FULL_MODELS,
				"Includes Fable (up to 50% of weekly limits), Opus, Sonnet, and Haiku subject to organization controls.",
			],
			[
				"enterprise",
				"Claude Enterprise",
				[...tierModels(CLAUDE_FABLE_IDS, "admin-opt-in"), ...CLAUDE_CORE_MODELS],
				"Usage bills at API rates or contract credits; Fable 5.2 stays off until an administrator enables it.",
			],
		]),
	},
	codex: {
		vendor: "codex",
		displayName: "ChatGPT and Codex (OpenAI)",
		defaultFamily: "openai",
		multiFamily: false,
		eligibility: "panos-and-fleet",
		eligibilityNote: "Eligible for Panos chat (on HTTP runtimes) and preset worker slots.",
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
		tiers: tierTable([
			["free", "ChatGPT Free", tierModels("gpt-6-luna"), "GPT-6 Luna only (subject to rollout)."],
			[
				"plus",
				"ChatGPT Plus",
				CODEX_FULL_PAID_MODELS,
				"Includes GPT-6.2 Sol, GPT-6.1 Terra, GPT-6 Luna, and limited GPT-6.2/6 Astra allowance.",
			],
			[
				"pro",
				"ChatGPT Pro",
				CODEX_FULL_PAID_MODELS,
				"Includes full Codex model lineup ($100, $200, and $500 tiers differ in allowance and Ultrafast speed).",
			],
			[
				"business",
				"ChatGPT Business",
				CODEX_FULL_PAID_MODELS,
				"Includes GPT-6.2 Astra, GPT-6.2 Sol, GPT-6.1 Sol, GPT-6.1 Terra, and GPT-6 Luna subject to workspace settings.",
			],
			[
				"enterprise",
				"ChatGPT Enterprise",
				[...tierModels(CODEX_GATED_IDS, "admin-opt-in"), ...CODEX_BASELINE_MODELS],
				"GPT-6.2 Astra, GPT-6.2 Sol, GPT-6.1 Sol, GPT-6 Astra, and GPT-6 Luna are off by default until a workspace administrator enables them.",
			],
		]),
	},
	copilot: {
		vendor: "copilot",
		displayName: "GitHub Copilot",
		defaultFamily: "anthropic",
		multiFamily: true,
		eligibility: "panos-and-fleet",
		eligibilityNote: "Eligible for Panos chat and preset worker slots through the official Copilot SDK.",
		cliModelDiscovery: {
			binary: "copilot",
			nonInteractiveCommand: null,
			protocol: "@microsoft/copilot-sdk client.listModels() (models.list RPC) or copilot --acp session/new",
			notes:
				"The copilot CLI has no standalone list-models subcommand; the official Copilot SDK client.listModels() queries enabled account models through the user's copilot login without PanCode reading tokens.",
		},
		sources: [
			"https://docs.github.com/en/copilot/get-started/plans",
			"https://docs.github.com/en/copilot/reference/ai-models/supported-models",
			"https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli/choose-a-model",
		],
		tiers: tierTable([
			["free", "Copilot Free", [], "Auto model selection only; no fixed per-role model can be pinned on this tier."],
			[
				"pro",
				"Copilot Pro",
				COPILOT_PRO_MODELS,
				"Includes Sonnet, Haiku, GPT-6.1 Terra, GPT-6 Luna, and Gemini 4 Hydrogen; omits Opus, Fable, Sol, Astra, Neon, Argon, and Carbon. Sonnet 4.6 is limited to annual plans.",
			],
			[
				"pro-plus",
				"Copilot Pro+",
				[...tierModels(`${COPILOT_FABLE_IDS} claude-opus-4.8 claude-sonnet-4.6`), ...COPILOT_FRONTIER_NON_FABLE_MODELS],
				"Includes full Anthropic (Fable, Opus, Sonnet, Haiku), OpenAI (Astra, Sol, Terra, Luna), and Gemini 4 lineups. Opus 4.8 and Sonnet 4.6 are limited to annual plans.",
			],
			[
				"max",
				"Copilot Max",
				[...tierModels(COPILOT_FABLE_IDS), ...COPILOT_FRONTIER_NON_FABLE_MODELS],
				"Includes current frontier Anthropic, OpenAI, and Gemini 4 lineups (omits legacy Claude Opus 4.8 and Sonnet 4.6).",
			],
			[
				"business",
				"Copilot Business",
				COPILOT_ORG_MODELS,
				"Includes Opus 5.5, Sonnet 5.5, Haiku 5.5, GPT-6.2 Astra/Sol, GPT-6.1 Terra, GPT-6 Luna, and Gemini 4; Fable requires admin opt-in.",
			],
			[
				"enterprise",
				"Copilot Enterprise",
				COPILOT_ORG_MODELS,
				"Matches Business model eligibility with larger credit allowance and priority access; Fable requires admin opt-in.",
			],
		]),
	},
	antigravity: {
		vendor: "antigravity",
		displayName: "Google Antigravity",
		defaultFamily: "google",
		multiFamily: true,
		eligibility: "fleet-workers",
		eligibilityNote:
			"Antigravity runs its own agent loop over agy acp under PanCode's approvals, so it serves workspace-edit and read-only fleet workers, read-only shadow recipes included; Panos chat, memory, compaction, verification and architect roles stay on another connection.",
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
		tiers: tierTable([
			["free", "Antigravity Free", ANTIGRAVITY_FREE_MODELS, "Gemini 4 Hydrogen after the 2026-11-30 model removals."],
			["plus", "Google AI Plus", ANTIGRAVITY_FREE_MODELS, "Same model eligibility as Free (Gemini 4 Hydrogen)."],
			[
				"pro",
				"Google AI Pro (paid)",
				ANTIGRAVITY_PAID_MODELS,
				"Paid Google AI Pro includes Gemini 4 Carbon, Neon, Hydrogen, plus Claude Opus 5.5 and Sonnet 5.5.",
			],
			[
				"ultra",
				"Google AI Ultra",
				ANTIGRAVITY_PAID_MODELS,
				"Highest Antigravity quotas across Gemini 4 and partner Claude 5.5 models.",
			],
			[
				"enterprise",
				"Gemini Enterprise",
				[
					...ANTIGRAVITY_PAID_GEMINI_MODELS,
					...tierModels("gemini-4-argon gemini-3.8-flash gemini-3.7-flash gemini-3.6-flash gemini-3.1-pro-preview"),
					...tierModels("claude-opus-5-5-medium claude-sonnet-5-5-medium", "admin-opt-in"),
				],
				"First-party Gemini models are enabled by default; partner Claude 5.5 models require admin opt-in.",
			],
		]),
	},
};

interface TierModelQueryOptions {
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
	return spec.models.filter(
		(entry) =>
			entry.access === "included" ||
			(entry.access === "usage-credits"
				? options.includeUsageCreditModels === true
				: options.includeAdminOptInModels === true),
	);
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

/** Map a PanCode runtime id to its subscription vendor, or null for API-key and local runtimes. */
export function subscriptionVendorForRuntime(runtimeId: string): SubscriptionVendor | null {
	const key = runtimeId.trim().toLowerCase();
	return Object.hasOwn(RUNTIME_TO_VENDOR, key) ? (RUNTIME_TO_VENDOR[key] ?? null) : null;
}

/** True for a vendor that runs its own agent and serves only fleet workers (Antigravity). */
export function servesFleetWorkersOnly(vendor: SubscriptionVendor): boolean {
	return SUBSCRIPTION_MODEL_INDEX[vendor].eligibility === "fleet-workers";
}
