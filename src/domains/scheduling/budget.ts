// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { RouteFundingFacts } from "../../core/funding-config.js";
import { isLocalFundedRoute, isSubscriptionFundedRoute } from "../../core/funding-config.js";
import { SESSION_COST_CEILING_REASON } from "../../core/session-cost-ceiling.js";
import type { PricedBy } from "../../core/telemetry/pricing.js";
import {
	renderCostRemaining,
	renderUsdEstimate,
	renderUsdLimit,
	renderUsdSetting,
	renderUsdSpend,
} from "../../core/telemetry/render.js";
import type { EffectivePricing, RuntimeDescriptor } from "../providers/index.js";

/**
 * Session budget state. Admission checks priced spend before the next paid
 * pay-per-token request; subscription-funded and unpriced routes carry no USD
 * spend ceiling and never enter this gate.
 */

export interface RouteCostFunding extends RouteFundingFacts {
	pricedBy?: PricedBy | undefined;
	reportsCallCost?: boolean | undefined;
}

function isLocalNativeRoute(route: RouteCostFunding): boolean {
	if (typeof route.runtime === "object" && route.runtime?.tier === "local-native") return true;
	const resolved = route.funding ?? null;
	return resolved !== null && resolved.status === "detected" && resolved.detection.signal === "local-native";
}

/**
 * True when USD spend ceilings (`safety.limits.sessionCostUsd`) apply to a route:
 * only pay-per-token routes carry a spend ceiling; subscription-funded and local/free routes do not.
 */
export function routeCarriesSpendCeiling(route: RouteCostFunding): boolean {
	if (isSubscriptionFundedRoute(route) || route.pricedBy === "free") return false;
	// Explicit rates or catalog/provider pricing still count against spend even on a local-native runtime.
	const priced = route.pricedBy === "connection-rates" || route.pricedBy === "catalog" || route.pricedBy === "provider";
	if (!priced && (isLocalFundedRoute(route) || isLocalNativeRoute(route))) return false;
	return route.pricedBy === "none" ? route.reportsCallCost === true : true;
}

export interface MeteredCallRoute extends RouteCostFunding {
	runtime: Pick<RuntimeDescriptor, "id" | "tier" | "auth" | "reportsCallCost">;
	wireModelId: string;
	pricing: EffectivePricing;
}

function hasPositivePricingRates(rates: EffectivePricing["rates"]): boolean {
	if (!rates) return false;
	return [rates, ...(rates.tiers ?? [])].some((tier) =>
		[tier.input, tier.output, tier.cacheRead, tier.cacheWrite].some(
			(rate) => typeof rate === "number" && Number.isFinite(rate) && rate > 0,
		),
	);
}

/**
 * Single-source predicate for whether a resolved call destination is metered
 * pay-per-token usage subject to `safety.meteredCalls` consent (#90).
 * First matching rule wins.
 */
export function isMeteredCall(route: MeteredCallRoute): boolean {
	// 1. Subscription seats (including an actual Copilot seat runtime, verified OAuth or recurring-fee pools).
	if (
		isSubscriptionFundedRoute({
			runtime: route.runtime,
			...(route.funding !== undefined ? { funding: route.funding } : {}),
		}) ||
		route.runtime.id === "copilot"
	) {
		return false;
	}
	// 2. Explicit positive connection rates override free suffixes and locality.
	if (route.pricing.pricedBy === "connection-rates") return true;
	// 3. Declared free, explicit all-zero rates, or local-native runtimes.
	if (route.pricing.pricedBy === "free" || isLocalNativeRoute(route)) return false;
	// 4. OpenRouter `:free` models without positive rates (conflicting positive rates win).
	if (
		route.runtime.id === "openrouter" &&
		route.wireModelId.endsWith(":free") &&
		!hasPositivePricingRates(route.pricing.rates)
	) {
		return false;
	}
	// 5. Positive catalog prices or provider-reported call cost (including provider-billed proxies).
	if (
		(route.pricing.pricedBy === "catalog" && hasPositivePricingRates(route.pricing.rates)) ||
		route.runtime.reportsCallCost === true ||
		route.reportsCallCost === true
	) {
		return true;
	}
	// 6. Non-seat cloud/API services remain metered even with `none`, no rates, or an unknown model.
	if (route.runtime.tier === "cloud") return true;
	// 7. Protocol-only proxies with `none` and no provider cost reporting: unknown, not metered by default.
	return false;
}

export type BudgetVerdict = "under" | "at" | "over";

/** Keep live and replayed ceiling remedies consistent with the durable block (#424). */
export function suggestedSessionCostCeilingUsd(currentUsd: number, ceilingUsd: number): number {
	return Math.ceil(Math.max(currentUsd * 1.1, ceilingUsd + 0.01) * 10_000) / 10_000;
}

/** The setting a ceiling stop asks the operator to raise. */
export const SESSION_COST_CEILING_SETTING = "safety.limits.sessionCostUsd";

/**
 * One ceiling stop as every surface describes it: the live `BudgetAlert`
 * payload, the durable `budgetBlock` ledger entry and the ACP frame all read
 * through here, so the TUI, ACP clients and the GUI name the same spend,
 * ceiling and raise (#424).
 */
export interface BudgetBlockView {
	level: "at" | "over";
	/** Priced spend so far. */
	currentUsd: number;
	/** Cost counted against the ceiling ahead of its settlement, such as running workers' meters (#434). */
	projectedUsd?: number;
	ceilingUsd: number;
	contextTokens?: number;
	raiseToUsd: number;
	/** How the spend was priced; absent when the stop had no pricing facts, and the spend reads as known. */
	pricing?: BudgetSpendPricing;
	/** Bounded sanitized priced-spend breakdown captured at the time of the stop (#90). */
	breakdown?: readonly string[];
}

/**
 * How the spend a stop compares was priced, as the read model's spend fold that admission reads words it: any estimated part
 * marks the amount `~`, and any sent call it could not price adds `+?`, so a stop never names estimated or partial
 * spend as known (#434 §6.3).
 */
export interface BudgetSpendPricing {
	estimated: boolean;
	unpriced: boolean;
}

/** Either part estimated or unpriced marks the sum; a part with no pricing facts adds none. */
export function combineBudgetPricing(
	a: BudgetSpendPricing | undefined,
	b: BudgetSpendPricing | undefined,
): BudgetSpendPricing | undefined {
	return a && b ? { estimated: a.estimated || b.estimated, unpriced: a.unpriced || b.unpriced } : (a ?? b);
}

/**
 * The session budget a spend leaves: the ceiling less that spend, so it carries the spend's estimate, and an unpriced
 * part of the spend makes it an upper bound rather than a lower one (#434 §6.3).
 */
export function budgetRemainingText(
	ceilingUsd: number,
	spentUsd: number,
	pricing: BudgetSpendPricing | undefined,
): string {
	return renderCostRemaining(ceilingUsd - spentUsd, pricing ?? { estimated: false, unpriced: false });
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

const MAX_BREAKDOWN_LINES = 8;
const MAX_BREAKDOWN_LINE_CHARS = 240;
// Strip ANSI CSI/OSC sequences, bidi controls and control characters before displaying or persisting breakdown lines.
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional terminal/control stripping
const ANSI_ESCAPE_RE = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\))/gu;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control character stripping
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]+/gu;
const BIDI_CONTROL_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

export function sanitizeBudgetBreakdown(value: unknown): readonly string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const lines: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string") continue;
		const clean = entry
			.replace(ANSI_ESCAPE_RE, "")
			.replace(BIDI_CONTROL_RE, "")
			.replace(CONTROL_CHAR_RE, " ")
			.replace(/\s+/gu, " ")
			.trim();
		if (clean.length === 0) continue;
		lines.push(clean.length > MAX_BREAKDOWN_LINE_CHARS ? `${clean.slice(0, MAX_BREAKDOWN_LINE_CHARS - 1)}…` : clean);
		if (lines.length >= MAX_BREAKDOWN_LINES) break;
	}
	return lines.length > 0 ? lines : undefined;
}

/** Null for a payload that is not a ceiling stop; a missing or stale raise is recomputed. */
export function readBudgetBlock(value: unknown): BudgetBlockView | null {
	if (!value || typeof value !== "object") return null;
	const p = value as Record<string, unknown>;
	if ((p.level !== "at" && p.level !== "over") || !finite(p.currentUsd) || !finite(p.ceilingUsd)) return null;
	const projectedUsd = finite(p.projectedUsd) && p.projectedUsd > 0 ? p.projectedUsd : 0;
	const counted = p.currentUsd + projectedUsd;
	const raiseToUsd =
		finite(p.raiseToUsd) && p.raiseToUsd > counted ? p.raiseToUsd : suggestedSessionCostCeilingUsd(counted, p.ceilingUsd);
	const rawPricing = p.pricing && typeof p.pricing === "object" ? (p.pricing as Record<string, unknown>) : null;
	const pricing =
		rawPricing && typeof rawPricing.estimated === "boolean" && typeof rawPricing.unpriced === "boolean"
			? { estimated: rawPricing.estimated, unpriced: rawPricing.unpriced }
			: undefined;
	const breakdown = sanitizeBudgetBreakdown(p.breakdown);
	return {
		level: p.level,
		currentUsd: p.currentUsd,
		...(projectedUsd > 0 ? { projectedUsd } : {}),
		ceilingUsd: p.ceilingUsd,
		...(finite(p.contextTokens) && p.contextTokens > 0 ? { contextTokens: p.contextTokens } : {}),
		raiseToUsd,
		...(pricing ? { pricing } : {}),
		...(breakdown ? { breakdown } : {}),
	};
}

/**
 * `$5.00 of $5.00 ceiling`, `~$5.00 est of …` or `$5.00 +? of …`, with more digits for a sub-cent ceiling. Projected
 * cost counts toward the amount compared and is named after the ceiling, since it has not settled yet (#434).
 */
function budgetBlockSpendText(
	block: Pick<BudgetBlockView, "currentUsd" | "projectedUsd" | "ceilingUsd" | "pricing">,
): string {
	const projected = block.projectedUsd ?? 0;
	const pending = projected > 0 ? ` (${renderUsdEstimate(projected)} pending)` : "";
	return `${renderUsdSpend(block.currentUsd + projected, block.pricing)} of ${renderUsdLimit(block.ceilingUsd)} ceiling${pending}`;
}

/** The one-line operator notice for a ceiling stop; `error` once spend has passed the ceiling. */
export function describeBudgetBlock(block: BudgetBlockView): { level: "warn" | "error"; text: string } {
	// Per-call context is what a raise would keep paying for, so the stop names it (#423).
	const perCall =
		block.contextTokens !== undefined
			? ` The next call sends ~${Math.round(block.contextTokens).toLocaleString("en-US")} context tokens.`
			: "";
	const over = block.level === "over";
	const headline = `[budget] Session priced spend ${budgetBlockSpendText(block)} ${over ? "exceeded" : "reached"}.${perCall} Paid requests are paused; raise ${SESSION_COST_CEILING_SETTING} to ${renderUsdSetting(block.raiseToUsd)} to resume.`;
	const detail =
		block.breakdown && block.breakdown.length > 0 ? `\n${block.breakdown.map((line) => `  ${line}`).join("\n")}` : "";
	return {
		level: over ? "error" : "warn",
		text: `${headline}${detail}`,
	};
}

export class SessionCostCeilingError extends Error {
	override readonly name = "SessionCostCeilingError";
	constructor(
		readonly currentUsd: number,
		readonly ceilingUsd: number,
		runCap?: RunCostCap,
		contextTokens?: number,
		pricing?: BudgetSpendPricing,
	) {
		// The context each call re-sends is the per-call cost a headless stop
		// cannot raise past, so the error names it when the caller knows it (#423).
		const perCall =
			finite(contextTokens) && contextTokens > 0
				? ` with ~${Math.round(contextTokens).toLocaleString("en-US")} context tokens per call`
				: "";
		super(
			runCap !== undefined && ceilingUsd >= runCap.ceilingUsd
				? `${SESSION_COST_CEILING_REASON}: this run's priced spend ${renderUsdSpend(currentUsd - runCap.startUsd, pricing)} reached its --max-cost-usd ${renderUsdLimit(runCap.maxUsd)} cap${perCall}`
				: `${SESSION_COST_CEILING_REASON}: session priced spend ${renderUsdSpend(currentUsd, pricing)} reached the ${renderUsdLimit(ceilingUsd)} ceiling${perCall}; raise safety.limits.sessionCostUsd`,
		);
	}
}

/**
 * A `pancode run --max-cost-usd` cap: the session's priced spend when the
 * run started, what the run may add, and their sum. The sum is the run's own
 * ceiling before any lower configured one, so a stop at it names the flag
 * rather than a setting that cannot lift it.
 */
export interface RunCostCap {
	maxUsd: number;
	startUsd: number;
	ceilingUsd: number;
}

export function createRunCostCap(startUsd: number, maxUsd: number): RunCostCap {
	return { maxUsd, startUsd, ceilingUsd: startUsd + maxUsd };
}

/**
 * `safety.limits.sessionCostUsd: 0` means no ceiling, and subscription-funded
 * or local routes carry no spend ceiling. Every reader that compares spend
 * against the configured value goes through here so none of them treats zero
 * or a subscription seat as a ceiling already crossed.
 */
export function sessionCeilingReached(spendUsd: number, ceilingUsd: number, route?: RouteCostFunding): boolean {
	if (route !== undefined && !routeCarriesSpendCeiling(route)) return false;
	return ceilingUsd > 0 && spendUsd >= ceilingUsd;
}

/**
 * The session ceiling a `pancode run --max-cost-usd` run admits paid requests
 * under: what the session already spent plus what the run may add, so a
 * continued session's earlier spend does not count against the run. A lower
 * configured ceiling (`safety.limits.sessionCostUsd`) still holds.
 */
export function runCostCeilingUsd(input: { spentUsd: number; runMaxUsd: number; configuredUsd: number }): number {
	const run = createRunCostCap(input.spentUsd, input.runMaxUsd).ceilingUsd;
	return input.configuredUsd > 0 ? Math.min(input.configuredUsd, run) : run;
}

export function budgetVerdict(ceilingUsd: number, currentUsd: number, route?: RouteCostFunding): BudgetVerdict {
	if (ceilingUsd <= 0) return "under";
	if (route !== undefined && !routeCarriesSpendCeiling(route)) return "under";
	if (currentUsd > ceilingUsd) return "over";
	if (currentUsd === ceilingUsd) return "at";
	return "under";
}
