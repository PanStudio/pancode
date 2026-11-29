// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Validation, canonicalization and English display names for `chat.replyLanguage`
 * (BCP 47 language tags such as `el`, `en`, or `pt-BR`).
 */

/**
 * Primary ISO 639 language subtag (2-3 ASCII letters) followed by optional script,
 * region or variant subtags (2-8 ASCII letters/digits each). Rejects 5-8 letter
 * primary subtags ("Greek", "english"), underscores, whitespace and 1-letter
 * extension/private-use introducers (`-u-`, `-t-`, `-x-`).
 */
const BCP47_LANGUAGE_TAG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u;
const NON_LANGUAGE_CODES: ReadonlySet<string> = new Set(["und", "zxx", "mul", "mis"]);

let englishLanguageNames: Intl.DisplayNames | undefined;

function displayNames(): Intl.DisplayNames {
	englishLanguageNames ??= new Intl.DisplayNames(["en"], { type: "language", fallback: "none" });
	return englishLanguageNames;
}

export type ParsedReplyLanguage = { ok: true; tag: string; name: string } | { ok: false; reason: string };

/** Parse and canonicalize a BCP 47 language tag, returning its canonical tag and English name. */
export function parseReplyLanguage(value: unknown): ParsedReplyLanguage {
	if (typeof value !== "string") {
		return { ok: false, reason: 'expected a BCP 47 language tag (such as "el", "en", or "pt-BR") or null' };
	}
	const trimmed = value.trim();
	if (trimmed.length === 0) {
		return { ok: false, reason: 'expected a non-empty BCP 47 language tag (such as "el", "en", or "pt-BR") or null' };
	}
	if (!BCP47_LANGUAGE_TAG.test(trimmed)) {
		return {
			ok: false,
			reason: `${JSON.stringify(trimmed)} is not a well-formed BCP 47 language tag (use a tag such as "el", "en", or "pt-BR")`,
		};
	}
	let canonical: string;
	let locale: Intl.Locale;
	try {
		canonical = Intl.getCanonicalLocales(trimmed)[0] ?? "";
		locale = new Intl.Locale(canonical);
	} catch {
		return {
			ok: false,
			reason: `${JSON.stringify(trimmed)} is not a well-formed BCP 47 language tag (use a tag such as "el", "en", or "pt-BR")`,
		};
	}
	if (
		canonical.length === 0 ||
		canonical !== locale.baseName ||
		NON_LANGUAGE_CODES.has(locale.language) ||
		locale.region === "ZZ" ||
		locale.script === "Zzzz"
	) {
		return {
			ok: false,
			reason: `${JSON.stringify(trimmed)} does not name a specific reply language (use a tag such as "el", "en", or "pt-BR")`,
		};
	}
	let name: string | undefined;
	try {
		name = displayNames().of(locale.baseName);
	} catch {
		name = undefined;
	}
	if (!name || name.trim().length === 0) {
		return {
			ok: false,
			reason: `${JSON.stringify(trimmed)} is not a recognized BCP 47 language tag (use a tag such as "el", "en", or "pt-BR")`,
		};
	}
	return { ok: true, tag: canonical, name };
}

/** Format a validated BCP 47 tag as `"<English name> (<tag>)"` for the system prompt. */
export function formatReplyLanguage(tag: string): string {
	const parsed = parseReplyLanguage(tag);
	return parsed.ok ? `${parsed.name} (${parsed.tag})` : tag;
}
