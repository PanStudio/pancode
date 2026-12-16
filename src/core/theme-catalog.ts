// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { BuiltinThemeId, ContrastMode } from "./appearance-settings.js";
import { adaptPalette, type ProjectedColor } from "./theme-contrast.js";
import { hexRgb, rgbXterm } from "./theme-sgr.js";
import {
	BRAND_GROUND,
	type Hex,
	type PaletteColor,
	paletteProjection,
	type Rgb,
	TERMINAL_PALETTE,
	type ThemeBackground,
} from "./theme-token-hex.js";

export type { BuiltinThemeId };

type CuratedThemeId = Exclude<BuiltinThemeId, "auto">;

export interface ThemeSpec {
	readonly id: CuratedThemeId;
	readonly label: string;
	readonly mode: ThemeBackground;
	readonly ground: { readonly paper: Hex; readonly ink: Hex };
	readonly overrides?: Readonly<Partial<Record<PaletteColor, Hex>>>;
	readonly minContrast?: ContrastMode;
}

/** Curated built-in themes shared by the terminal UI and PanTerm color projection. */
export const BUILTIN_THEMES: Readonly<Record<CuratedThemeId, ThemeSpec>> = {
	"pancode-dark": {
		id: "pancode-dark",
		label: "PanCode Dark",
		mode: "dark",
		ground: BRAND_GROUND.dark,
	},
	"pancode-light": {
		id: "pancode-light",
		label: "PanCode Light",
		mode: "light",
		ground: BRAND_GROUND.light,
	},
	"pancode-dark-soft": {
		id: "pancode-dark-soft",
		label: "PanCode Dark Soft",
		mode: "dark",
		ground: { paper: "#1b1e21", ink: "#d8d5cc" },
	},
	"pancode-light-soft": {
		id: "pancode-light-soft",
		label: "PanCode Light Soft",
		mode: "light",
		ground: { paper: "#e8e2d5", ink: "#222526" },
	},
	"high-contrast-dark": {
		id: "high-contrast-dark",
		label: "High Contrast Dark",
		mode: "dark",
		ground: { paper: "#000000", ink: "#ffffff" },
		minContrast: "high",
	},
	"high-contrast-light": {
		id: "high-contrast-light",
		label: "High Contrast Light",
		mode: "light",
		ground: { paper: "#ffffff", ink: "#000000" },
		minContrast: "high",
	},
};

/** Resolve `"auto"` to the default brand theme for `fallbackMode`, or return the named curated theme. */
export function resolveBuiltinTheme(id: BuiltinThemeId, fallbackMode: ThemeBackground): ThemeSpec {
	if (id === "auto") {
		return fallbackMode === "light" ? BUILTIN_THEMES["pancode-light"] : BUILTIN_THEMES["pancode-dark"];
	}
	return BUILTIN_THEMES[id];
}

/** Raise user contrast to `"high"` whenever the chosen theme mandates a high-contrast floor. */
export function effectiveContrastMode(spec: ThemeSpec, userContrast: ContrastMode): ContrastMode {
	return spec.minContrast === "high" || userContrast === "high" ? "high" : "normal";
}

/**
 * Project a theme's palette for its declared scheme, applying any theme overrides and extension skin
 * overrides. When `backgroundRgb` is provided, re-solves surfaces and foregrounds against it at the
 * theme's effective contrast floor while leaving `fixed` skin entries untouched.
 */
export function projectThemePalette(
	spec: ThemeSpec,
	contrast: ContrastMode = "normal",
	backgroundRgb: Rgb | null = null,
	fixed: ReadonlySet<PaletteColor> = new Set(),
	skinOverrides?: Readonly<Partial<Record<PaletteColor, Hex>>>,
): Record<PaletteColor, ProjectedColor> {
	const projected = Object.fromEntries(
		(Object.keys(TERMINAL_PALETTE) as PaletteColor[]).map((name): [PaletteColor, ProjectedColor] => {
			const override = skinOverrides?.[name] ?? spec.overrides?.[name];
			const [hex, xterm] = override === undefined ? paletteProjection(name, spec.mode) : [override, 0];
			const rgb = hexRgb(hex);
			return [name, { rgb, xterm: override === undefined ? xterm : rgbXterm(rgb) }];
		}),
	) as Record<PaletteColor, ProjectedColor>;
	if (backgroundRgb === null) return projected;
	return adaptPalette(projected, backgroundRgb, spec.mode, fixed, effectiveContrastMode(spec, contrast));
}
