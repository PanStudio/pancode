// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolveRole, type SemanticRole, STRUCTURAL_ROLES, TEXT_ROLES } from "../../core/theme-roles.js";
import {
	contrastRatio,
	type PaletteColor,
	type Rgb,
	relativeLuminance,
	TERMINAL_PALETTE,
	type ThemeBackground,
	xtermRgb,
} from "../../core/theme-token-hex.js";
import { oklchLightnessRamp } from "./oklch.js";

/**
 * Contrast rules for the palette, solved against the background the terminal
 * reports. Each color is paired with the surfaces it is painted on and a level,
 * and takes the strictest result across them. Text needs 4.5:1 and every mark
 * without words needs 3:1, the WCAG floor for non-text contrast: a frame or
 * divider tells the operator where a card or a section ends, and a meter's
 * reserve segment is painted in the divider color. A word on a rule is painted
 * in a text role.
 *
 * An ink that passes stays unchanged. One that fails moves in OKLCH lightness
 * at its original hue, reducing chroma only where sRGB runs out. Indexed colors
 * stay in the 16-255 range: 0-15 belong to the terminal's theme, and bright
 * black often falls below 3:1 on a dark background.
 */
const CONTRAST_TEXT = 4.5;
const CONTRAST_UI = 3;
const CONTRAST_HAIRLINE = 3;
const HAIRLINES = new Set<PaletteColor>(["border", "divider"]);

export interface ProjectedColor {
	readonly rgb: Rgb;
	readonly xterm: number;
}

/** The terminal's own background, or a palette color painted behind this one. */
type ContrastSurface = "application" | PaletteColor;
interface ContrastRule {
	readonly level: number;
	readonly surfaces: readonly ContrastSurface[];
}

const SURFACE_TINT = {
	surface: { tint: "neutralStrong", dark: 0.07, light: 0.05 },
	selectionSurface: { tint: "cyanFocal", dark: 0.2, light: 0.12 },
	yoloSurface: { tint: "warning", dark: 0.12, light: 0.08 },
} as const satisfies Partial<Record<PaletteColor, { tint: PaletteColor; dark: number; light: number }>>;
const isSurface = (color: PaletteColor): color is keyof typeof SURFACE_TINT => Object.hasOwn(SURFACE_TINT, color);

const STRUCTURAL_TEXT = new Set<string>([
	"syntaxKeyword",
	"syntaxKey",
	"syntaxString",
	"syntaxLiteral",
	"syntaxComment",
]);
const YOLO_CONTEXT = { surface: "composer", mode: "yolo" } as const;
const READING_SURFACES = ["application", "surface", "selectionSurface", "yoloSurface"] as const;

function buildRules(): ReadonlyMap<PaletteColor, ContrastRule> {
	const roles = Object.keys(TEXT_ROLES) as SemanticRole[];
	const rules = new Map<PaletteColor, ContrastRule>();
	const raise = (color: PaletteColor, level: number): void => {
		if (level > (rules.get(color)?.level ?? 0)) rules.set(color, { level, surfaces: READING_SURFACES });
	};
	for (const role of roles) {
		raise(resolveRole(role).color, CONTRAST_TEXT);
		raise(resolveRole(role, YOLO_CONTEXT).color, CONTRAST_TEXT);
	}
	for (const [role, color] of Object.entries(STRUCTURAL_ROLES) as [string, PaletteColor][]) {
		if (isSurface(color) || color === "onAccent") continue;
		raise(color, STRUCTURAL_TEXT.has(role) ? CONTRAST_TEXT : HAIRLINES.has(color) ? CONTRAST_HAIRLINE : CONTRAST_UI);
	}
	// The one inverse pair: onSelection text sits on the selection badge.
	rules.set("onAccent", { level: CONTRAST_TEXT, surfaces: ["cyanFocal"] });
	return rules;
}
const RULES = buildRules();

const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];

function mix(from: Rgb, to: Rgb, amount: number): Rgb {
	return [
		Math.round(from[0] + (to[0] - from[0]) * amount),
		Math.round(from[1] + (to[1] - from[1]) * amount),
		Math.round(from[2] + (to[2] - from[2]) * amount),
	];
}

/** The lowest contrast of one luminance against the luminances of the surfaces it is painted on. */
function worstContrast(luminance: number, grounds: readonly number[]): number {
	return Math.min(...grounds.map((ground) => contrastRatio(luminance, ground)));
}

/** White or black, whichever holds more contrast on every ground. */
function strongerInk(grounds: readonly number[]): Rgb {
	return worstContrast(relativeLuminance(WHITE), grounds) >= worstContrast(relativeLuminance(BLACK), grounds)
		? WHITE
		: BLACK;
}

/** Tints retreat along their RGB mix; foregrounds move in OKLCH toward the stronger endpoint. */
function solveContrast(color: Rgb, grounds: readonly number[], level: number, tintGround?: Rgb): Rgb {
	const holds = (rgb: Rgb): boolean => worstContrast(relativeLuminance(rgb), grounds) >= level;
	if (holds(color)) return color;
	const end = tintGround ?? strongerInk(grounds);
	if (!holds(end)) return end;
	const at = tintGround ? (t: number) => mix(color, end, t) : oklchLightnessRamp(color, end === WHITE ? 1 : 0);
	const steps = tintGround ? 10 : 14;
	let low = 0;
	let high = 1;
	let best = end;
	for (let step = 0; step < steps; step += 1) {
		const middle = (low + high) / 2;
		const trial = at(middle);
		if (holds(trial)) {
			high = middle;
			best = trial;
		} else low = middle;
	}
	return best;
}

const XTERM = Array.from({ length: 240 }, (_, offset) => {
	const rgb = xtermRgb(offset + 16);
	return { index: offset + 16, rgb, luminance: relativeLuminance(rgb) };
});

function distance(a: Rgb, b: Rgb): number {
	return (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
}

/** The indexed color nearest `target` that holds `level` on the surfaces; the strongest one when none does. */
function xtermForContrast(target: Rgb, grounds: readonly number[], level: number): number {
	let nearest: number | null = null;
	let nearestDistance = Number.POSITIVE_INFINITY;
	let strongest = XTERM[0]?.index ?? 16;
	let strongestContrast = 0;
	for (const { index, rgb, luminance } of XTERM) {
		const contrast = worstContrast(luminance, grounds);
		if (contrast > strongestContrast) {
			strongest = index;
			strongestContrast = contrast;
		}
		if (contrast < level) continue;
		const away = distance(rgb, target);
		if (away < nearestDistance) {
			nearest = index;
			nearestDistance = away;
		}
	}
	return nearest ?? strongest;
}

/**
 * Re-solve a projected palette for the background the terminal reported.
 * Surfaces come first, tinted from that background so they sit on it rather than
 * punching a fixed hole in it; every foreground then lifts against them. Colors
 * in `fixed` are a skin's own choice and stay as declared.
 */
export function adaptPalette<Color extends ProjectedColor>(
	base: Readonly<Record<PaletteColor, Color>>,
	background: Rgb,
	scheme: ThemeBackground,
	fixed: ReadonlySet<PaletteColor> = new Set(),
): Record<PaletteColor, ProjectedColor> {
	const adapted = { ...base } as Record<PaletteColor, ProjectedColor>;
	// The stronger ink on the actual ground always clears 4.5:1. Keep that same ink viable
	// on every owned tint, including its independently quantized indexed color.
	const readingInk = [relativeLuminance(strongerInk([relativeLuminance(background)]))];
	for (const [color, tint] of Object.entries(SURFACE_TINT) as [
		keyof typeof SURFACE_TINT,
		(typeof SURFACE_TINT)[keyof typeof SURFACE_TINT],
	][]) {
		if (fixed.has(color)) continue;
		const target = mix(background, base[tint.tint].rgb, tint[scheme]);
		adapted[color] = {
			rgb: solveContrast(target, readingInk, CONTRAST_TEXT, background),
			xterm: xtermForContrast(target, readingInk, CONTRAST_TEXT),
		};
	}
	for (const color of Object.keys(TERMINAL_PALETTE) as PaletteColor[]) {
		const rule = RULES.get(color);
		if (rule === undefined || fixed.has(color)) continue;
		const painted = (read: (surface: ProjectedColor) => Rgb): number[] =>
			rule.surfaces.map((surface) => relativeLuminance(surface === "application" ? background : read(adapted[surface])));
		const rgb = solveContrast(
			base[color].rgb,
			painted((surface) => surface.rgb),
			rule.level,
		);
		const xtermGrounds = painted((surface) => xtermRgb(surface.xterm));
		const xterm =
			worstContrast(relativeLuminance(xtermRgb(base[color].xterm)), xtermGrounds) >= rule.level
				? base[color].xterm
				: xtermForContrast(rgb, xtermGrounds, rule.level);
		adapted[color] = { rgb, xterm };
	}
	return adapted;
}
