// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { renderCredit } from "../../core/telemetry/render.js";
import { accountPseudonym } from "./pool-reading.js";

/**
 * Shared reader for Anthropic's OAuth usage endpoint.
 *
 * Two runtimes spend an Anthropic subscription: the `claude-code` CLI with
 * its own stored login, and `anthropic-max` with the OAuth credential PanCode
 * itself holds. The account surface is the same endpoint and the same two
 * response shapes, so only the token source differs. This module owns the
 * request and the parsing; each adapter owns its credential.
 *
 * The endpoint has shipped both a `limits[]` array and flat
 * `five_hour`/`seven_day` buckets, and has been observed serving both at
 * once. The array wins when present because only it carries severity,
 * the active flag, and per-model scope.
 */

import { sha256Hex } from "../../core/hash.js";
import { isRecord } from "../../core/type-guards.js";
import { asIsoString, asNumber, fetchUsageJson, sortUsageWindows } from "./provider-common.js";
import type { UsageCredits, UsageSnapshot, UsageWindow } from "./types.js";

export const ANTHROPIC_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const ANTHROPIC_OAUTH_BETA = "oauth-2025-04-20";

/** What one usage read produced, before an adapter stamps its own identity on it. */
export interface AnthropicUsageOutcome {
	status: UsageSnapshot["status"];
	message: string | null;
	windows: UsageWindow[];
	credits: UsageCredits | null;
	retryAfterSeconds: number | null;
	/** The pool of the organization the response named (`anthropic-organization-id`); absent when it named none. */
	accountPseudonym?: string;
}

export interface AnthropicUsageDependencies {
	fetch: typeof globalThis.fetch;
	timeoutMs: number;
}

function outcome(
	status: UsageSnapshot["status"],
	message: string | null,
	extra: Partial<AnthropicUsageOutcome> = {},
): AnthropicUsageOutcome {
	return { status, message, windows: [], credits: null, retryAfterSeconds: null, ...extra };
}

/**
 * Read current Anthropic usage with a bearer token, reporting failure as a status. The timeout covers the body as
 * well as the headers: a response whose body stalls would otherwise hold the caller, and its sibling adapter queued
 * behind it, indefinitely.
 */
export async function fetchAnthropicUsage(
	token: string,
	dependencies: AnthropicUsageDependencies,
): Promise<AnthropicUsageOutcome> {
	const fetched = await fetchUsageJson(
		ANTHROPIC_USAGE_URL,
		{
			Authorization: `Bearer ${token}`,
			"anthropic-beta": ANTHROPIC_OAUTH_BETA,
		},
		dependencies,
	);
	if (!fetched.ok) {
		return outcome(fetched.status, fetched.message, { retryAfterSeconds: fetched.retryAfterSeconds });
	}
	const organization = fetched.headers.get("anthropic-organization-id");
	// The same scope the inference stream derives from this header, so poll and stream name one pool.
	const pool = accountPseudonym("anthropic", organization ? sha256Hex(organization).slice(0, 12) : null);
	return outcome("ok", null, {
		windows: usageWindows(fetched.body),
		credits: usageCredits(fetched.body.spend),
		...(pool === undefined ? {} : { accountPseudonym: pool }),
	});
}

/** Windows from `limits[]` when the endpoint sends it, otherwise the flat buckets. */
function usageWindows(body: Record<string, unknown>): UsageWindow[] {
	const fromLimits = windowsFromLimits(body.limits);
	return sortUsageWindows(fromLimits.length > 0 ? fromLimits : windowsFromFlat(body));
}

function windowsFromLimits(raw: unknown): UsageWindow[] {
	if (!Array.isArray(raw)) return [];
	const windows: UsageWindow[] = [];
	for (const entry of raw) {
		if (!isRecord(entry)) continue;
		const percent = asNumber(entry.percent);
		if (percent === null) continue;
		const common: Pick<UsageWindow, "usedPct" | "resetsAt" | "severity" | "active"> = {
			usedPct: percent,
			resetsAt: asIsoString(entry.resets_at),
		};
		if (typeof entry.severity === "string") common.severity = entry.severity;
		if (entry.is_active === true) common.active = true;
		if (entry.kind === "session") {
			windows.push({ key: "session", label: "5h", short: "5h", ...common });
		} else if (entry.kind === "weekly_all") {
			windows.push({ key: "weekly", label: "Weekly", short: "wk", ...common });
		} else if (entry.kind === "weekly_scoped") {
			const name = scopeName(entry.scope);
			if (name === null) continue;
			windows.push({ key: `weekly_scoped.${slug(name)}`, label: name, scope: name, ...common });
		}
	}
	return windows;
}

function windowsFromFlat(body: Record<string, unknown>): UsageWindow[] {
	const windows: UsageWindow[] = [];
	const fiveHour = bucketWindow(body.five_hour, "session", "5h", "5h");
	if (fiveHour !== null) windows.push(fiveHour);
	const sevenDay = bucketWindow(body.seven_day, "weekly", "Weekly", "wk");
	if (sevenDay !== null) windows.push(sevenDay);
	return windows;
}

function bucketWindow(raw: unknown, key: string, label: string, short: string): UsageWindow | null {
	if (!isRecord(raw)) return null;
	const usedPct = asNumber(raw.utilization);
	if (usedPct === null) return null;
	return { key, label, short, usedPct, resetsAt: asIsoString(raw.resets_at) };
}

function scopeName(raw: unknown): string | null {
	if (!isRecord(raw)) return null;
	const model = raw.model;
	if (!isRecord(model)) return null;
	const name = typeof model.display_name === "string" ? model.display_name.trim() : "";
	if (name.length === 0) return null;
	return slug(name) === "all-models" || slug(name) === "all" ? null : name;
}

/** Credit balance from the `spend` block, present only for credit-billed plans. */
function usageCredits(raw: unknown): UsageCredits | null {
	if (!isRecord(raw) || raw.enabled !== true) return null;
	const percent = asNumber(raw.percent);
	const limit = majorAmount(raw.limit);
	if (limit === null) {
		return percent === null ? null : { display: `${percent.toFixed(0)}% used`, usedPct: percent };
	}
	const used = majorAmount(raw.used);
	if (used === null) return null;
	const currency = isRecord(raw.limit) && typeof raw.limit.currency === "string" ? raw.limit.currency : "USD";
	const usedPct = percent ?? (limit > 0 ? (used / limit) * 100 : null);
	return { display: `${renderCredit(used, currency)} / ${renderCredit(limit, currency)}`, usedPct };
}

function majorAmount(raw: unknown): number | null {
	if (!isRecord(raw)) return null;
	const minor = asNumber(raw.amount_minor);
	if (minor === null) return null;
	const exponent = asNumber(raw.exponent) ?? 0;
	return minor / 10 ** exponent;
}

function slug(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}
