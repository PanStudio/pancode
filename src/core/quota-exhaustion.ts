// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { redactSecretsText } from "../lib/secrets/redact.js";
import { redactStreamingSecretString, redactUrlCredentials } from "../lib/secrets/redaction.js";

export type ProviderQuotaKind = "free-daily" | "quota";

interface ProviderQuotaExhaustion {
	kind: ProviderQuotaKind;
	resetAt?: string;
}

const EXCLUDED_NON_QUOTA_EXHAUSTION =
	/\b(?:disk|filesystem|inotify|storage)\s+quota\b|^antigravity\s+quota\s+exhausted\b/im;

const FREE_DAILY_QUOTA_PATTERN =
	/\bfree-models-per-day\b|add\s+\d+\s+credits?\s+to\s+unlock\b[^\n]{0,80}\bper\s+day\b|GenerateRequestsPerDay[\w-]*FreeTier/i;

const TERMINAL_PROVIDER_QUOTA_PATTERN =
	/\binsufficient_quota\b|\bexceeded\s+your\s+current\s+quota\b|\binsufficient\s+credits\b|\b(?:credit|key)\s+limit\s+exceeded\b|\bmonthly\s+usage\s+limit\s+reached\b|\bquota\s+exceeded\b[^\n]{0,80}\b(?:per\s+day|daily|monthly)\b|\bout\s+of\s+budget\b|\b(?:GoUsageLimitError|FreeUsageLimitError|subscription_sharing_usage_limit_exceeded|subscription_sharing_workplace_individual_usage_limit_exceeded)\b|"code"\s*:\s*"?1308(?![0-9])/i;

function formatUtcTimestamp(ms: number): string | null {
	const date = new Date(ms);
	if (!Number.isFinite(date.getTime())) return null;
	const iso = date.toISOString();
	const seconds = date.getUTCSeconds();
	return `${iso.slice(0, 10)} ${seconds === 0 ? iso.slice(11, 16) : iso.slice(11, 19)} UTC`;
}

/** Format an HTTP rate-limit reset header (epoch ms/s or ISO-8601) into a concise UTC timestamp. */
export function formatRateLimitResetHeader(value: string | null | undefined): string | null {
	if (!value) return null;
	const trimmed = value.trim();
	if (/^\d{10,13}$/u.test(trimmed)) {
		const num = Number(trimmed);
		return formatUtcTimestamp(trimmed.length >= 13 ? num : num * 1000);
	}
	if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u.test(trimmed)) {
		const ms = Date.parse(trimmed);
		return Number.isFinite(ms) ? formatUtcTimestamp(ms) : null;
	}
	return null;
}

function extractBodyResetAt(message: string): string | null {
	const headerInBody = /"x-ratelimit-reset"\s*:\s*"?(\d{10,13})"?/iu.exec(message)?.[1];
	if (headerInBody !== undefined) {
		const formatted = formatRateLimitResetHeader(headerInBody);
		if (formatted !== null) return formatted;
	}
	const iso =
		/(?:resets?(?:\s+at)?|quotaResetTimeStamp)\s*[:=]?\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/iu.exec(
			message,
		)?.[1];
	if (iso !== undefined) {
		const formatted = formatRateLimitResetHeader(iso);
		if (formatted !== null) return formatted;
	}
	const phrase = /\bresets?\s+(?:daily\s+at\s+|at\s+|on\s+)([A-Za-z0-9: ,+-]{3,40}?)(?=[.;"\n}]|$)/iu.exec(message)?.[1];
	return phrase ? phrase.trim() : null;
}

/**
 * Identify terminal provider quota or credit exhaustion (such as OpenRouter `free-models-per-day` or API credit caps),
 * distinct from transient per-minute rate limits that clear after a short retry.
 */
export function parseProviderQuotaExhaustion(
	message: string | null | undefined,
	headerResetAt?: string | null,
): ProviderQuotaExhaustion | null {
	if (!message || message.length === 0) return null;
	if (EXCLUDED_NON_QUOTA_EXHAUSTION.test(message)) return null;
	const freeDaily = FREE_DAILY_QUOTA_PATTERN.test(message);
	if (!freeDaily && !TERMINAL_PROVIDER_QUOTA_PATTERN.test(message)) return null;
	const resetAt = headerResetAt ?? extractBodyResetAt(message) ?? undefined;
	return {
		kind: freeDaily ? "free-daily" : "quota",
		...(resetAt !== undefined ? { resetAt } : {}),
	};
}

export function isProviderQuotaExhausted(message: string | null | undefined): boolean {
	return parseProviderQuotaExhaustion(message) !== null;
}

export function quotaExhaustedHeadline(kind: ProviderQuotaKind, resetAt?: string): string {
	const base =
		kind === "free-daily"
			? "This route's free daily quota is used up."
			: "This route's provider quota or credit limit is used up.";
	return resetAt ? `${base} Resets ${resetAt}.` : base;
}

export function quotaExhaustedAdvice(): string {
	return "PanCode stopped and did not switch routes. You can keep working locally without the agent (for example running your Python scripts or notebooks), wait for the reset, or switch routes with /model.";
}

const UPSTREAM_SCAN_LIMIT = 8_192;
const UPSTREAM_RAW_MAX_CHARS = 240;

function sanitizeUpstreamText(value: string): string {
	return redactSecretsText(
		redactUrlCredentials(redactStreamingSecretString(value, true)).replace(
			/(\b(?:authorization["']?\s*[:=]\s*["']?\s*)?(?:Bearer|Basic)\s+)[^\s"'<>]+/gi,
			"$1[redacted]",
		),
		{ count: 0 },
	)
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function decodeQuotedJsonField(sample: string, key: "raw" | "provider_name"): string | null {
	const pattern = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`, "u");
	const quoted = pattern.exec(sample)?.[1];
	if (!quoted) return null;
	try {
		const decoded: unknown = JSON.parse(`"${quoted}"`);
		return typeof decoded === "string" ? sanitizeUpstreamText(decoded) : null;
	} catch {
		return null;
	}
}

/**
 * Extract the upstream provider name and message from an OpenRouter error payload (`metadata.provider_name` and
 * `metadata.raw`), redacted and clipped, so TUI and headless errors share one readable summary instead of stopping at
 * OpenRouter's generic `"Provider returned error"`.
 */
export function openRouterUpstreamSummary(value: string): string | null {
	const jsonStart = value.indexOf("{");
	if (jsonStart < 0) return null;
	const sample = value.slice(jsonStart, jsonStart + UPSTREAM_SCAN_LIMIT);
	const raw = decodeQuotedJsonField(sample, "raw");
	const providerName = decodeQuotedJsonField(sample, "provider_name");
	if (!raw && !providerName) return null;
	const clippedRaw =
		raw && raw.length > UPSTREAM_RAW_MAX_CHARS ? `${raw.slice(0, UPSTREAM_RAW_MAX_CHARS - 1).trimEnd()}…` : raw;
	if (providerName && clippedRaw) return `${providerName}: ${clippedRaw}`;
	return clippedRaw ?? providerName;
}
