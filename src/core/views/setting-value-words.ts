// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared plain-English wording for setting values across the terminal, CLI and GUI client (#51).
 * Pure and browser-safe: value-imports only within `src/core/views/` and imports no Node builtins.
 */

import { countNoun } from "./count-words.js";

const BCP47_LANGUAGE_TAG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u;
const NON_LANGUAGE_CODES: ReadonlySet<string> = new Set(["und", "zxx", "mul", "mis"]);

let englishLanguageNames: Intl.DisplayNames | undefined;

function replyLanguageName(value: string): string | undefined {
	const trimmed = value.trim();
	if (trimmed.length === 0 || !BCP47_LANGUAGE_TAG.test(trimmed)) return undefined;
	try {
		const canonical = Intl.getCanonicalLocales(trimmed)[0] ?? "";
		const locale = new Intl.Locale(canonical);
		if (
			canonical.length === 0 ||
			canonical !== locale.baseName ||
			NON_LANGUAGE_CODES.has(locale.language) ||
			locale.region === "ZZ" ||
			locale.script === "Zzzz"
		)
			return undefined;
		englishLanguageNames ??= new Intl.DisplayNames(["en"], { type: "language", fallback: "none" });
		const name = englishLanguageNames.of(locale.baseName);
		return name && name.trim().length > 0 ? name : undefined;
	} catch {
		return undefined;
	}
}

/** Plain-English wording for `0` on settings where zero disables a limit, wait or retry cap. */
const ZERO_VALUE_WORDS: Readonly<Record<string, string>> = {
	"chat.maxOutputTokens": "Model limit",
	"context.workingSet.minEvictableTokens": "Any size",
	"context.workingSet.rearmFraction": "No wait",
	"context.memory.sideShare": "No limit",
	"chat.retry.maxRetries": "No retries",
	"fleet.retry.maxRetries": "No retries",
	"chat.retry.firstTokenStallMs": "Wait indefinitely",
	"chat.retry.streamStallMs": "No limit",
	"fleet.retry.routeCooldownMs": "No wait",
	"safety.limits.sessionCostUsd": "No limit",
	"safety.limits.autonomousToolCalls": "No limit",
	"safety.limits.autonomousMinutes": "No limit",
	"safety.limits.autonomousTokens": "No limit",
	"safety.limits.bashIdleTimeoutMs": "No limit",
	"safety.sandboxCacheMaxGiB": "No limit",
	"safety.unattendedAfterMs": "Wait forever",
	"integrations.externalAgents.defaults.turnTimeoutMs": "No limit",
};

const FRACTION_PERCENT_PATHS: ReadonlySet<string> = new Set([
	"context.compaction.threshold",
	"context.workingSet.target",
	"context.workingSet.rearmFraction",
	"context.memory.sideShare",
]);

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const SECOND_MS = 1_000;
const MEBIBYTE = 1_048_576;

/** Format a positive configured dollar ceiling identically to `renderUsdLimit`, without Node or telemetry imports. */
function formatPositiveLimit(value: number): string {
	if (value < 0.00000001) return `$${value.toExponential(2)}`;
	const digits = value < 0.01 ? Math.min(8, Math.max(4, Math.ceil(-Math.log10(value)))) : 2;
	const text = value.toFixed(digits);
	return `$${text}`;
}

export function settingValueWords(
	path: string,
	value: string,
	control?: {
		kind: string;
		choices?: readonly string[] | undefined;
		labels?: Readonly<Record<string, string>> | undefined;
	},
): string {
	if (path === "chat.replyLanguage") {
		if (value === "" || value === "(automatic)") return "Match my language";
		const language = replyLanguageName(value);
		if (language !== undefined) return language;
	}
	if (path === "safety.review.cadenceToolCalls" && (value === "" || value === "(automatic)")) return "At turn end";
	const named = control?.labels && Object.hasOwn(control.labels, value) ? control.labels[value] : undefined;
	if (named) return named;
	if (control?.kind === "boolean" && value === "true") return "On";
	if (control?.kind === "boolean" && value === "false") return "Off";
	if (path === "integrations.git.commitAttribution" && value === "enabled") return "On";
	if (path === "integrations.git.commitAttribution" && value === "disabled") return "Off";
	if (path.endsWith("thinkingLevel") && value && value !== "(unset)" && value !== "(automatic)")
		return value === "xhigh" ? "Extra high" : `${value[0]?.toUpperCase()}${value.slice(1)}`;
	if (
		value === "(automatic)" ||
		(value === "" && control?.kind === "number") ||
		(value === "auto" &&
			(control?.choices?.includes("auto") || path === "fleet.concurrency" || path === "fleet.worktrees.root"))
	)
		return "Automatic";
	if (path === "fleet.worktrees.root" && value === "disk") return "Disk";
	if (path === "fleet.worktrees.root" && value === "tmpfs") return "Memory";
	if (value === "(empty)" || value === "(none)") return "None";
	if (value === "(unset)") return "Not set";
	if (value === "(connection default)") return "Connection default";
	if (value === "(session connection)") return "Chat connection";
	if (value === "(orchestrator connection)") return "Chat model";
	if (value === "(config directory)") return "Default location";
	if (value === "(local only)") return "Local only";
	if (value === "(unconfirmed)") return "Not confirmed";
	if (value === "(built-in)") return "Built in";
	if (value === "(defaults)") return "Default keys";
	if (value === "(turn end only)") return "At turn end";
	if (value === "0") {
		const zero = ZERO_VALUE_WORDS[path];
		if (zero !== undefined) return zero;
	}
	if ((control?.kind === "list" || control?.kind === "json") && (value.startsWith("[") || value.startsWith("{"))) {
		try {
			const collection: unknown = JSON.parse(value);
			const count = Array.isArray(collection)
				? collection.length
				: collection !== null && typeof collection === "object"
					? Object.keys(collection).length
					: 0;
			if (path === "fleet.rosters") return count === 0 ? "No rosters" : countNoun(count, "roster");
			if (path === "fleet.hosts") return count === 0 ? "No remote hosts" : countNoun(count, "remote host");
			if (path === "interface.keybindings") return count === 0 ? "Default keys" : countNoun(count, "custom key");
			if (path === "integrations.externalAgents.entries")
				return count === 0 ? "No external agents" : countNoun(count, "external agent");
			if (path === "chat.modelPicker.favorites") return count === 0 ? "No favorites" : countNoun(count, "favorite");
			return countNoun(count, "entry", "entries");
		} catch {
			// The editor shows the unparsed value while an invalid draft is being corrected.
		}
	}
	if (control?.kind !== "number" && path !== "fleet.concurrency") return value;
	const number = Number(value);
	if (!value.trim() || !Number.isFinite(number)) return value;
	if (number === 0) {
		const zero = ZERO_VALUE_WORDS[path];
		if (zero !== undefined) return zero;
	}
	if (path.endsWith("Ms")) {
		if (number >= HOUR_MS && number % HOUR_MS === 0) return countNoun(number / HOUR_MS, "hour");
		if (number >= MINUTE_MS && number % MINUTE_MS === 0) return countNoun(number / MINUTE_MS, "minute");
		if (number >= SECOND_MS && number % SECOND_MS === 0) return countNoun(number / SECOND_MS, "second");
		return `${number.toLocaleString("en-US")} ms`;
	}
	if (path === "safety.limits.autonomousMinutes") {
		if (number >= 60 && number % 60 === 0) return countNoun(number / 60, "hour");
		return countNoun(number, "minute");
	}
	if (path.endsWith("Seconds")) {
		if (number >= 60 && number % 60 === 0) return countNoun(number / 60, "minute");
		return countNoun(number, "second");
	}
	if (path.endsWith("Bytes") || path.includes("BytesPer")) {
		if (number >= MEBIBYTE && number % MEBIBYTE === 0) return `${(number / MEBIBYTE).toLocaleString("en-US")} MB`;
		return `${(number / 1024).toLocaleString("en-US")} KB`;
	}
	if (path === "safety.sandboxCacheMaxGiB") return `${number.toLocaleString("en-US")} GiB`;
	if (path.endsWith("MiB")) {
		if (number >= 1024 && number % 1024 === 0) return `${(number / 1024).toLocaleString("en-US")} GiB`;
		return `${number.toLocaleString("en-US")} MiB`;
	}
	if (path === "interface.frameRate") return `${number} fps`;
	if (path === "safety.limits.sessionCostUsd") return number <= 0 ? "No limit" : formatPositiveLimit(number);
	if (FRACTION_PERCENT_PATHS.has(path) || path.endsWith(".ratio")) return `${Math.round(number * 100)}%`;
	if (path.endsWith("Percent")) return `${number.toLocaleString("en-US")}%`;
	return number.toLocaleString("en-US");
}

/**
 * Plain-English meaning for one value of a setting, resolving an own exact entry first and falling back to a
 * `"*"` template whose `{value}` token is replaced with `settingValueWords(path, value, control)`.
 * Never reads prototype properties, never returns an unexpanded `"*"` template, and skips empty or invalid drafts.
 */
export function settingValueMeaning(
	path: string,
	value: string,
	valueHelp?: Readonly<Record<string, string>>,
	control?: {
		kind: string;
		choices?: readonly string[] | undefined;
		labels?: Readonly<Record<string, string>> | undefined;
	},
): string | undefined {
	if (!valueHelp) return undefined;
	if (value !== "*" && Object.hasOwn(valueHelp, value)) return valueHelp[value];
	if ((value === "(automatic)" || value === "(turn end only)") && Object.hasOwn(valueHelp, "")) return valueHelp[""];
	const trimmed = value.trim();
	if (trimmed === "") return undefined;
	if (control?.kind === "number" || path === "fleet.concurrency") {
		const num = Number(trimmed);
		if (!Number.isFinite(num) || num < 0) return undefined;
		if (path === "fleet.concurrency" && (!Number.isSafeInteger(num) || num < 1)) return undefined;
		const canonical = String(num === 0 ? 0 : num);
		if (Object.hasOwn(valueHelp, canonical)) return valueHelp[canonical];
	}
	if (path === "chat.replyLanguage" && replyLanguageName(trimmed) === undefined) return undefined;
	if (!Object.hasOwn(valueHelp, "*")) return undefined;
	const template = valueHelp["*"];
	if (template === undefined) return undefined;
	return template.replaceAll("{value}", settingValueWords(path, trimmed, control));
}
