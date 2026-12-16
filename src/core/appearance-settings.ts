// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Zero-dependency appearance constants, types, and pure validators shared by
 * settings schema/validation, window settings, theme modules, and PanTerm
 * config generation without pulling OKLCH or palette tables into Stage 0.
 */

export const BUILTIN_THEME_IDS = [
	"auto",
	"pancode-dark",
	"pancode-light",
	"pancode-dark-soft",
	"pancode-light-soft",
	"high-contrast-dark",
	"high-contrast-light",
] as const;

export type BuiltinThemeId = (typeof BUILTIN_THEME_IDS)[number];

export const CONTRAST_MODES = ["normal", "high"] as const;

export type ContrastMode = (typeof CONTRAST_MODES)[number];

export const DEFAULT_PANTERM_FONT_FAMILY = "JetBrainsMono Nerd Font Mono";
export const DEFAULT_PANTERM_FONT_SIZE = 15;
export const MIN_PANTERM_FONT_SIZE = 8;
export const MAX_PANTERM_FONT_SIZE = 36;

export interface PantermAppearanceOptions {
	readonly theme?: BuiltinThemeId;
	readonly contrast?: ContrastMode;
	readonly fontFamily?: string;
	readonly fontSize?: number;
}

export interface ResolvedPantermAppearance {
	readonly theme: BuiltinThemeId;
	readonly contrast: ContrastMode;
	readonly fontFamily: string;
	readonly fontSize: number;
}

// Reject ASCII control chars (0x00..0x1f), DEL (0x7f), double quotes, and backslashes.
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional validation rejecting control chars in font names
const FONT_FAMILY_PATTERN = /^[^\x00-\x1f\x7f"\\]{1,80}$/u;

export function isValidFontFamily(value: string): boolean {
	return value.length >= 1 && value.length <= 80 && FONT_FAMILY_PATTERN.test(value);
}

export function resolveAppearanceOptions(
	options?:
		| PantermAppearanceOptions
		| {
				readonly theme?: unknown;
				readonly contrast?: unknown;
				readonly fontFamily?: unknown;
				readonly fontSize?: unknown;
		  }
		| null,
): ResolvedPantermAppearance {
	const rawTheme: unknown = options?.theme;
	const theme: BuiltinThemeId =
		typeof rawTheme === "string" && (BUILTIN_THEME_IDS as readonly string[]).includes(rawTheme)
			? (rawTheme as BuiltinThemeId)
			: "auto";
	const rawContrast: unknown = options?.contrast;
	const contrast: ContrastMode = rawContrast === "high" ? "high" : "normal";
	const rawFamily: unknown = options?.fontFamily;
	let fontFamily = DEFAULT_PANTERM_FONT_FAMILY;
	if (typeof rawFamily === "string" && rawFamily.length > 0) {
		const trimmed = rawFamily.trim();
		if (isValidFontFamily(trimmed)) fontFamily = trimmed;
	}
	const rawSize: unknown = options?.fontSize;
	const fontSize =
		typeof rawSize === "number" &&
		Number.isInteger(rawSize) &&
		rawSize >= MIN_PANTERM_FONT_SIZE &&
		rawSize <= MAX_PANTERM_FONT_SIZE
			? rawSize
			: DEFAULT_PANTERM_FONT_SIZE;
	return { theme, contrast, fontFamily, fontSize };
}
