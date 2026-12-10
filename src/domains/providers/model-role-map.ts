// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { PancodeSettings } from "../../core/config.js";
import { settingsValuesEqual } from "../../core/config.js";
import type { RouteSetRaw, RouteSetsRaw, RouteTableRaw } from "../../core/route-layers.js";
import { findBuiltinRuntimeBootMetadata } from "../../core/runtimes/boot-manifest.js";
import { formatControlValue } from "../../core/settings-controls.js";
import { isRecord } from "../../core/type-guards.js";

/** Date the shipped vendor subscription tables below were verified against public vendor documentation. */
export const SUBSCRIPTION_MODEL_INDEX_DATE = "2026-12-02";

export const SUBSCRIPTION_VENDORS = ["claude", "codex", "copilot", "antigravity"] as const;
export type SubscriptionVendor = (typeof SUBSCRIPTION_VENDORS)[number];

const MODEL_FAMILIES = ["anthropic", "openai", "google"] as const;
export type ModelFamily = (typeof MODEL_FAMILIES)[number];

const MODEL_CLASSES = ["haiku-class", "sonnet-class", "opus-class", "fable-class"] as const;
export type ModelClass = (typeof MODEL_CLASSES)[number];

/**
 * How a subscription tier grants access to a model:
 * - included: covered by the subscription's standard allowance.
 * - usage-credits: requires separate pay-as-you-go usage credits beyond the plan allowance.
 * - admin-opt-in: disabled by default until an organization or workspace administrator enables it.
 */
type ModelAccessKind = "included" | "usage-credits" | "admin-opt-in";

interface ClassifiedModel {
	readonly id: string;
	readonly family: ModelFamily;
	readonly classes: readonly [ModelClass, ...ModelClass[]];
	readonly rank: number;
}

interface SubscriptionModelEntry extends ClassifiedModel {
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
	 * workers whose recipes edit the workspace, never Panos chat, memory, compaction, shadow or verification roles.
	 */
	readonly eligibility: "panos-and-fleet" | "fleet-workers";
	readonly eligibilityNote: string;
	readonly cliModelDiscovery: CliModelDiscoverySpec;
	readonly sources: ReadonlyArray<string>;
	readonly tiers: Readonly<Record<string, SubscriptionTierSpec>>;
}

const CLAUDE_LINE_CLASS: Readonly<Record<string, ModelClass>> = {
	fable: "fable-class",
	opus: "opus-class",
	sonnet: "sonnet-class",
	haiku: "haiku-class",
};

const GPT_LINE_CLASS: Readonly<Record<string, ModelClass>> = {
	astra: "fable-class",
	sol: "opus-class",
	terra: "sonnet-class",
	codex: "sonnet-class",
	luna: "haiku-class",
	mini: "haiku-class",
	nano: "haiku-class",
};

const GEMINI_LINE_CLASSES: Readonly<Record<string, readonly [ModelClass, ...ModelClass[]]>> = {
	carbon: ["fable-class"],
	neon: ["opus-class", "sonnet-class"],
	argon: ["sonnet-class"],
	pro: ["sonnet-class"],
	hydrogen: ["haiku-class"],
	flash: ["haiku-class"],
};

function parseVersionRank(majorText: string | undefined, minorText: string | undefined, hasSuffix: boolean): number {
	const major = Number(majorText ?? "0");
	const minor = Number(minorText ?? "0");
	if (!Number.isFinite(major) || !Number.isFinite(minor)) return 0;
	// Prefer base release ids over specialized suffixes (for example healthcare or fast preview) at the same version.
	return major * 1000 + minor - (hasSuffix ? 0.5 : 0);
}

/**
 * Classify a wire model id into its family, role class labels, and relative rank.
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
	if (Object.hasOwn(CLAUDE_LINE_CLASS, lower)) {
		const modelClass = CLAUDE_LINE_CLASS[lower];
		if (modelClass) return { id: stripped, family: "anthropic", classes: [modelClass], rank: hasBracketSuffix ? 0.5 : 1 };
	}

	const claude =
		/^claude-(fable|opus|sonnet|haiku)-(\d+)(?:[.-](\d{1,2})(?=$|[-.]))?(?:[-.]([\w.-]+))?$/u.exec(lower) ??
		/^claude-(\d+)(?:[.-](\d{1,2}))?-(opus|sonnet|haiku)(?:[-.]([\w.-]+))?$/u.exec(lower);
	if (claude) {
		const legacy = claude[1] !== undefined && /^\d+$/u.test(claude[1]);
		const line = (legacy ? claude[3] : claude[1]) ?? "";
		const rank = parseVersionRank(
			legacy ? claude[1] : claude[2],
			legacy ? claude[2] : claude[3],
			hasBracketSuffix || Boolean(claude[4]),
		);
		return { id: stripped, family: "anthropic", classes: [CLAUDE_LINE_CLASS[line] ?? "haiku-class"], rank };
	}

	const gpt = /^gpt-(\d+)(?:\.(\d{1,2})(?=$|[-.]))?-(astra|sol|terra|luna|codex|mini|nano)(?:[-.]([\w.-]+))?$/u.exec(
		lower,
	);
	if (gpt) {
		const line = gpt[3] ?? "";
		const suffix = gpt[4];
		const miniCodex = line === "codex" && suffix !== undefined && /(?:^|[-.])(mini|nano)(?:$|[-.])/u.test(suffix);
		const modelClass = miniCodex ? "haiku-class" : (GPT_LINE_CLASS[line] ?? "haiku-class");
		return {
			id: stripped,
			family: "openai",
			classes: [modelClass],
			rank: parseVersionRank(gpt[1], gpt[2], hasBracketSuffix || Boolean(suffix)),
		};
	}

	const gemini =
		/^gemini-(\d+)(?:\.(\d{1,2})(?=$|[-.]))?-(carbon|neon|argon|hydrogen|pro|flash)(?:[-.]([\w.-]+))?$/u.exec(lower);
	if (gemini) {
		const classes = GEMINI_LINE_CLASSES[gemini[3] ?? ""] ?? (["haiku-class"] as const);
		return {
			id: stripped,
			family: "google",
			classes,
			rank: parseVersionRank(gemini[1], gemini[2], hasBracketSuffix || Boolean(gemini[4])),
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
		"gpt-6.1-terra gpt-5.3-codex gpt-6-luna gpt-5.6-luna gemini-4-hydrogen gemini-3.8-flash",
);
const COPILOT_FABLE_IDS = "claude-fable-5.2 claude-fable-5.1 claude-fable-5";
const COPILOT_FRONTIER_NON_FABLE_MODELS = tierModels(
	"claude-opus-5.5 claude-sonnet-5.5 claude-sonnet-5 claude-haiku-5.5 claude-haiku-4.5 " +
		"gpt-6.2-astra gpt-6-astra gpt-6.2-sol gpt-6.1-sol gpt-6-sol gpt-5.6-sol " +
		"gpt-6.1-terra gpt-5.3-codex gpt-6-luna gpt-5.6-luna " +
		"gemini-4-carbon gemini-4-neon gemini-4-argon gemini-4-hydrogen gemini-3.8-flash",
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
			"Antigravity runs its own agent loop over agy acp under PanCode's approvals, so it serves workspace-edit fleet workers; Panos chat, memory, compaction, shadow, read-only, verification and architect roles stay on another connection.",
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
	/** The route key onboarding writes this role's route to. */
	readonly slot: string;
}

function roleDef(
	id: PanCodeRoleId,
	label: string,
	desiredClass: ModelClass,
	requiresChatRuntime: boolean,
	slot: string,
): PanCodeRoleDefinition {
	return { id, label, desiredClass, requiresChatRuntime, slot };
}

/** Role mapping across PanCode's chat loop, side surfaces, and agents. */
export const PANCODE_ROLE_DEFINITIONS: ReadonlyArray<PanCodeRoleDefinition> = [
	roleDef("panos-chat", "Panos main chat", "opus-class", true, "main"),
	roleDef("critical-verdicts", "Critical safety and release verdicts", "opus-class", false, "agents.deep"),
	roleDef(
		"harness-mechanics",
		"Shadow agents, context bootstrap, and harness mechanics",
		"haiku-class",
		false,
		"agents.fast",
	),
	roleDef("memory", "Proactive memory", "haiku-class", true, "memory"),
	roleDef("portable-compaction", "Portable compaction", "haiku-class", true, "compaction"),
	roleDef("workers", "Verifiers, testers, reviewers, and token-heavy workers", "sonnet-class", false, "agents"),
	roleDef("architect", "Architect and serious work", "fable-class", false, "architect"),
];

/**
 * Fallback class order within the same family when `desiredClass` is absent on the seat.
 * Stepping down avoids jumping into higher-cost classes for opus/fable; sonnet prefers opus before haiku for quality.
 */
const SAME_FAMILY_FALLBACK_ORDER: Readonly<Record<ModelClass, ReadonlyArray<ModelClass>>> = {
	"fable-class": ["opus-class", "sonnet-class", "haiku-class"],
	"opus-class": ["sonnet-class", "fable-class", "haiku-class"],
	"sonnet-class": ["opus-class", "haiku-class", "fable-class"],
	"haiku-class": ["sonnet-class", "opus-class", "fable-class"],
};

export interface SubscriptionConnectionInput extends TierModelQueryOptions {
	connectionId: string;
	vendor: SubscriptionVendor;
	runtimeId?: string;
	chatEligible?: boolean;
	tier?: string;
	/** Model ids reported by the vendor's official CLI or SDK; authoritative over the static tier table when supplied. */
	reportedModels?: ReadonlyArray<string>;
	preferredFamily?: ModelFamily;
}

interface ResolveRoleMapInput {
	primary: SubscriptionConnectionInput;
	/** Other connected subscriptions proposed (never silently routed) when the primary seat lacks the family. */
	otherConnections?: ReadonlyArray<SubscriptionConnectionInput>;
}

interface AssignedRoleRoute {
	readonly connectionId: string;
	readonly vendor: SubscriptionVendor;
	readonly modelId: string;
	readonly family: ModelFamily;
	readonly assignedClass: ModelClass;
}

export interface CrossSubscriptionProposal extends AssignedRoleRoute {
	readonly matchKind: "same-family-exact" | "same-family-fallback" | "other-family-exact" | "other-family-fallback";
	readonly reason: string;
}

interface RoleAssignmentBase {
	readonly role: PanCodeRoleId;
	readonly desiredClass: ModelClass;
	readonly reason: string;
}

export type RoleAssignment = RoleAssignmentBase &
	(
		| { readonly resolution: "exact" | "same-family-fallback"; readonly assigned: AssignedRoleRoute }
		| {
				readonly resolution: "cross-subscription-proposal";
				readonly assigned: null;
				readonly proposal: CrossSubscriptionProposal;
		  }
		| { readonly resolution: "unassigned"; readonly assigned: null; readonly sameSeatAlternative?: AssignedRoleRoute }
	);

export interface SubscriptionRoleMap {
	readonly indexDate: string;
	readonly primaryConnectionId: string;
	readonly primaryVendor: SubscriptionVendor;
	readonly primaryTier?: string;
	readonly preferredFamily: ModelFamily;
	readonly inventorySource: "cli-reported" | "tier-index" | "none";
	readonly roles: Readonly<Record<PanCodeRoleId, RoleAssignment>>;
}

interface PreparedConnection {
	readonly input: SubscriptionConnectionInput;
	readonly chatEligible: boolean;
	readonly models: ReadonlyArray<ClassifiedModel>;
	readonly inventorySource: "cli-reported" | "tier-index" | "none";
}

function prepareConnection(input: SubscriptionConnectionInput): PreparedConnection {
	const meta =
		input.runtimeId !== undefined ? findBuiltinRuntimeBootMetadata(input.runtimeId.trim().toLowerCase()) : null;
	const chatEligible = input.chatEligible ?? (meta === null || meta.kind === "http");
	if (input.reportedModels !== undefined) {
		const seen = new Set<string>();
		const models: ClassifiedModel[] = [];
		for (const rawId of input.reportedModels) {
			const classified = classifyModelId(rawId, input.vendor);
			const key = classified?.id.toLowerCase();
			if (!classified || !key || seen.has(key)) continue;
			seen.add(key);
			models.push(classified);
		}
		return { input, chatEligible, models, inventorySource: "cli-reported" };
	}
	if (input.tier !== undefined && tierSpecFor(input.vendor, input.tier) !== undefined) {
		return {
			input,
			chatEligible,
			models: listTierModels(input.vendor, input.tier, input),
			inventorySource: "tier-index",
		};
	}
	return { input, chatEligible, models: [], inventorySource: "none" };
}

interface FamilyMatch {
	readonly model: ClassifiedModel;
	readonly assignedClass: ModelClass;
	readonly fallbackStep: number;
}

function selectInFamily(
	models: ReadonlyArray<ClassifiedModel>,
	family: ModelFamily,
	desiredClass: ModelClass,
): FamilyMatch | null {
	const classes = [desiredClass, ...SAME_FAMILY_FALLBACK_ORDER[desiredClass]];
	for (let step = 0; step < classes.length; step += 1) {
		const target = classes[step];
		if (!target) continue;
		let best: ClassifiedModel | null = null;
		for (const model of models) {
			if (model.family === family && model.classes.includes(target) && (best === null || model.rank > best.rank)) {
				best = model;
			}
		}
		if (best !== null) return { model: best, assignedClass: target, fallbackStep: step };
	}
	return null;
}

/** The one role a fleet-workers vendor serves. */
const FLEET_WORKERS_ROLE: PanCodeRoleId = "workers";

/** Why a connection cannot serve a role, or null when it can. */
function roleBlockedReason(conn: PreparedConnection, role: PanCodeRoleDefinition): string | null {
	const label = `Connection ${conn.input.connectionId} (${conn.input.runtimeId ?? conn.input.vendor})`;
	if (SUBSCRIPTION_MODEL_INDEX[conn.input.vendor].eligibility === "fleet-workers" && role.id !== FLEET_WORKERS_ROLE)
		return `${label} runs its own agent loop and serves only workspace-edit workers, not ${role.label.toLowerCase()}`;
	if (role.requiresChatRuntime && !conn.chatEligible)
		return `${label} is worker-only and cannot serve ${role.label.toLowerCase()}`;
	return null;
}

function toRoute(conn: PreparedConnection, match: FamilyMatch, family: ModelFamily): AssignedRoleRoute {
	return {
		connectionId: conn.input.connectionId,
		vendor: conn.input.vendor,
		modelId: match.model.id,
		family,
		assignedClass: match.assignedClass,
	};
}

function pickCrossSubscriptionProposal(
	role: PanCodeRoleDefinition,
	preferredFamily: ModelFamily,
	others: ReadonlyArray<PreparedConnection>,
): CrossSubscriptionProposal | null {
	const families = [preferredFamily, ...MODEL_FAMILIES.filter((family) => family !== preferredFamily)];
	// Prefer same-family over other-family, then closer fallback class, then higher version rank within the same family.
	let best: { conn: PreparedConnection; family: ModelFamily; match: FamilyMatch; sameFamily: boolean } | null = null;
	for (const candidate of others) {
		if (roleBlockedReason(candidate, role) !== null) continue;
		for (const family of families) {
			const match = selectInFamily(candidate.models, family, role.desiredClass);
			if (!match) continue;
			const sameFamily = family === preferredFamily;
			const beatsBest =
				best === null ||
				(sameFamily && !best.sameFamily) ||
				(sameFamily === best.sameFamily &&
					(match.fallbackStep < best.match.fallbackStep ||
						(match.fallbackStep === best.match.fallbackStep &&
							family === best.family &&
							match.model.rank > best.match.model.rank)));
			if (beatsBest) best = { conn: candidate, family, match, sameFamily };
			// Within one candidate connection, stop checking other families once preferredFamily matches.
			if (sameFamily) break;
		}
	}
	if (!best) return null;
	const route = toRoute(best.conn, best.match, best.family);
	return {
		...route,
		matchKind: `${best.sameFamily ? "same-family" : "other-family"}-${best.match.fallbackStep === 0 ? "exact" : "fallback"}`,
		reason: `Propose ${route.connectionId}/${route.modelId} (${route.family} ${route.assignedClass}) from connected ${route.vendor} subscription for explicit operator approval.`,
	};
}

function sameSeatOtherFamilyAlternative(
	primary: PreparedConnection,
	preferredFamily: ModelFamily,
	role: PanCodeRoleDefinition,
): AssignedRoleRoute | undefined {
	if (roleBlockedReason(primary, role) !== null) return undefined;
	let best: { match: FamilyMatch; family: ModelFamily } | undefined;
	for (const family of MODEL_FAMILIES) {
		if (family === preferredFamily) continue;
		const match = selectInFamily(primary.models, family, role.desiredClass);
		if (match && (best === undefined || match.fallbackStep < best.match.fallbackStep)) best = { match, family };
	}
	return best ? toRoute(primary, best.match, best.family) : undefined;
}

/**
 * Pure subscription-to-role resolver. Assigns each role to the primary seat's preferred family
 * (exact then same-family fallback), or proposes another connected subscription without silent
 * cross-account routing. A fleet-workers vendor (Antigravity) serves only the workers role, for the agents that edit
 * the workspace.
 */
export function resolveSubscriptionRoleMap(input: ResolveRoleMapInput): SubscriptionRoleMap {
	const primary = prepareConnection(input.primary);
	const vendorSpec = SUBSCRIPTION_MODEL_INDEX[input.primary.vendor];
	const preferredFamily =
		input.primary.preferredFamily ??
		(vendorSpec.multiFamily
			? MODEL_FAMILIES.find((family) => primary.models.some((model) => model.family === family))
			: undefined) ??
		vendorSpec.defaultFamily;
	const base = {
		indexDate: SUBSCRIPTION_MODEL_INDEX_DATE,
		primaryConnectionId: input.primary.connectionId,
		primaryVendor: input.primary.vendor,
		...(input.primary.tier !== undefined ? { primaryTier: input.primary.tier } : {}),
		preferredFamily,
		inventorySource: primary.inventorySource,
	};

	const others = (input.otherConnections ?? [])
		.filter((candidate) => candidate.connectionId !== input.primary.connectionId)
		.map(prepareConnection);

	const roles = {} as Record<PanCodeRoleId, RoleAssignment>;
	for (const role of PANCODE_ROLE_DEFINITIONS) {
		const blocked = roleBlockedReason(primary, role);
		const match = blocked !== null ? null : selectInFamily(primary.models, preferredFamily, role.desiredClass);
		if (match) {
			const exact = match.fallbackStep === 0;
			roles[role.id] = {
				role: role.id,
				desiredClass: role.desiredClass,
				resolution: exact ? "exact" : "same-family-fallback",
				assigned: toRoute(primary, match, preferredFamily),
				reason: exact
					? `Matched ${preferredFamily} ${role.desiredClass} model ${match.model.id} on ${primary.input.connectionId}.`
					: `Seat ${primary.input.connectionId} offers no ${preferredFamily} ${role.desiredClass} model; fell back to same-family ${match.assignedClass} model ${match.model.id}.`,
			};
			continue;
		}

		const proposal = pickCrossSubscriptionProposal(role, preferredFamily, others);
		if (proposal) {
			const why =
				blocked !== null
					? `${blocked}.`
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

		const sameSeatAlternative = sameSeatOtherFamilyAlternative(primary, preferredFamily, role);
		const reason =
			blocked !== null
				? `${blocked}, and no connected subscription that can was supplied.`
				: primary.inventorySource === "none"
					? `No subscription tier or CLI-reported model list was supplied for ${primary.input.connectionId}.`
					: `Seat ${primary.input.connectionId} offers no ${preferredFamily} model for ${role.label.toLowerCase()} and no other connected subscription can cover it.`;
		roles[role.id] = {
			role: role.id,
			desiredClass: role.desiredClass,
			resolution: "unassigned",
			assigned: null,
			reason,
			...(sameSeatAlternative !== undefined ? { sameSeatAlternative } : {}),
		};
	}

	return { ...base, roles };
}

/** Onboarding writes `routeSets` (the new route set) and `routes` (activating it via `use`). */
type RoleMapSettingsLeafPath = "routeSets" | "routes";

type RoleMapSettingsSnapshot = Pick<PancodeSettings, "routeSets" | "routes">;

export interface SettingsLeafChange {
	readonly path: RoleMapSettingsLeafPath;
	/** Control text value ready for `applyControlValue` and `configure_pancode`. */
	readonly value: string;
	readonly before: unknown;
	readonly after: unknown;
	readonly preview: string;
}

interface CrossSubscriptionDiffProposal {
	readonly role: PanCodeRoleId;
	readonly proposal: CrossSubscriptionProposal;
	/** Exact leaf edits that would be added if the operator explicitly accepts this proposal. */
	readonly changes: ReadonlyArray<SettingsLeafChange>;
}

interface RoleMapSettingsDiff {
	/** The route set edit, safe for one approval and apply. */
	readonly changes: ReadonlyArray<SettingsLeafChange>;
	/** Unapproved cross-subscription proposals kept out of `changes` so no cross-account route applies silently. */
	readonly proposals: ReadonlyArray<CrossSubscriptionDiffProposal>;
	/** Roles that remained unassigned with no eligible route. */
	readonly unassigned: ReadonlyArray<{ readonly role: PanCodeRoleId; readonly reason: string }>;
	readonly patch: { routeSets?: RouteSetsRaw; routes?: RouteTableRaw };
}

interface BuildRoleMapDiffOptions {
	/** Cross-subscription role proposals the operator explicitly approved for inclusion in `changes`. */
	acceptedProposals?: ReadonlyArray<PanCodeRoleId>;
}

type RoleRoute = Pick<AssignedRoleRoute, "connectionId" | "modelId" | "vendor">;

/** True for a vendor that runs its own agent and serves only workspace-edit workers (Antigravity). */
export function servesFleetWorkersOnly(vendor: SubscriptionVendor): boolean {
	return SUBSCRIPTION_MODEL_INDEX[vendor].eligibility === "fleet-workers";
}

/** The route set named for the primary seat, its roles updated and activated via `routes.use`. */
function buildChangesForRoutes(
	setName: string,
	routes: Readonly<Partial<Record<PanCodeRoleId, RoleRoute>>>,
	current: RoleMapSettingsSnapshot,
): { changes: SettingsLeafChange[]; patch: RoleMapSettingsDiff["patch"] } {
	if (Object.keys(routes).length === 0) return { changes: [], patch: {} };
	const existing = current.routeSets[setName];
	const body: RouteSetRaw = isRecord(existing) ? structuredClone(existing) : {};
	for (const roleDef of PANCODE_ROLE_DEFINITIONS) {
		const route = routes[roleDef.id];
		if (route) body[roleDef.slot] = `${route.connectionId}/${route.modelId}`;
	}
	const nextSets: RouteSetsRaw = { ...structuredClone(current.routeSets), [setName]: body };
	const nextRoutes: RouteTableRaw = { ...structuredClone(current.routes), use: setName };
	const changes: SettingsLeafChange[] = [];
	const patch: { routeSets?: RouteSetsRaw; routes?: RouteTableRaw } = {};
	if (!settingsValuesEqual(nextSets, current.routeSets)) {
		changes.push({
			path: "routeSets",
			value: JSON.stringify(nextSets),
			before: current.routeSets,
			after: nextSets,
			preview: `routeSets: ${formatControlValue(current.routeSets)} -> ${formatControlValue(nextSets)}`,
		});
		patch.routeSets = nextSets;
	}
	if (!settingsValuesEqual(nextRoutes, current.routes)) {
		changes.push({
			path: "routes",
			value: JSON.stringify(nextRoutes),
			before: current.routes,
			after: nextRoutes,
			preview: `routes: ${formatControlValue(current.routes)} -> ${formatControlValue(nextRoutes)}`,
		});
		patch.routes = nextRoutes;
	}
	return { changes, patch };
}

/**
 * Convert a resolved subscription role map into one edit of `presets`: a preset named for the primary connection,
 * made active. Unaccepted cross-subscription proposals are returned separately so they can be presented for explicit
 * operator approval without ever creating a silent cross-account route. A fleet-workers route (Antigravity) is left
 * unassigned: it serves only the workspace-edit agents of its group, which the operator pins by hand.
 */
export function buildRoleMapSettingsDiff(
	plan: SubscriptionRoleMap,
	currentSettings: RoleMapSettingsSnapshot,
	options: BuildRoleMapDiffOptions = {},
): RoleMapSettingsDiff {
	const accepted = new Set<PanCodeRoleId>(options.acceptedProposals ?? []);
	const activeRoutes: Partial<Record<PanCodeRoleId, RoleRoute>> = {};
	const pendingProposals: Array<{ role: PanCodeRoleId; proposal: CrossSubscriptionProposal }> = [];
	const unassigned: Array<{ role: PanCodeRoleId; reason: string }> = [];

	for (const roleDef of PANCODE_ROLE_DEFINITIONS) {
		const assignment = plan.roles[roleDef.id];
		const route =
			assignment.assigned ?? (assignment.resolution === "cross-subscription-proposal" ? assignment.proposal : null);
		if (route !== null && servesFleetWorkersOnly(route.vendor)) {
			unassigned.push({
				role: roleDef.id,
				reason: `${route.connectionId} serves only workspace-edit agents; set a slot to it by hand and pin those agents to it with the preset's agents map`,
			});
		} else if (assignment.assigned !== null) {
			activeRoutes[roleDef.id] = assignment.assigned;
		} else if (assignment.resolution === "cross-subscription-proposal") {
			if (accepted.has(assignment.role)) activeRoutes[roleDef.id] = assignment.proposal;
			else pendingProposals.push({ role: roleDef.id, proposal: assignment.proposal });
		} else if (assignment.resolution === "unassigned") {
			unassigned.push({ role: roleDef.id, reason: assignment.reason });
		}
	}

	// `use` names the active preset, so a connection with that id gets a preset name of its own.
	const presetName = plan.primaryConnectionId === "use" ? "use-preset" : plan.primaryConnectionId;
	const { changes, patch } = buildChangesForRoutes(presetName, activeRoutes, currentSettings);
	const afterActive = {
		routeSets: patch.routeSets ?? currentSettings.routeSets,
		routes: patch.routes ?? currentSettings.routes,
	};
	const proposals: CrossSubscriptionDiffProposal[] = pendingProposals.map(({ role, proposal }) => ({
		role,
		proposal,
		changes: buildChangesForRoutes(presetName, { [role]: proposal }, afterActive).changes,
	}));
	return { changes, proposals, unassigned, patch };
}
