// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ContrastMode } from "./appearance-settings.js";
import { oklchLightnessRamp, type Rgb } from "./theme-oklch.js";
import { resolveRole, type SemanticRole, STRUCTURAL_ROLES, TEXT_ROLES } from "./theme-roles.js";
import {
	contrastRatio,
	type PaletteColor,
	relativeLuminance,
	TERMINAL_PALETTE,
	type ThemeBackground,
	xtermRgb,
} from "./theme-token-hex.js";

/**
 * Contrast rules for the palette, solved against the background the terminal
 * reports (or a curated theme's declared ground). Each color is paired with
 * the surfaces it is painted on and a level, and takes the strictest result
 * across them. Normal contrast enforces WCAG AA (4.5:1 text, 3:1 non-text and
 * hairlines); high contrast enforces AAA (7:1 text, 4.5:1 non-text and
 * hairlines).
 *
 * An ink that passes stays unchanged. One that fails moves in OKLCH lightness
 * at its original hue, reducing chroma only where sRGB runs out. Indexed colors
 * stay in the 16-255 range: 0-15 belong to the terminal's theme, and bright
 * black often falls below 3:1 on a dark background.
 */
export type { ContrastMode };

interface ContrastFloors {
	readonly text: number;
	readonly ui: number;
	readonly hairline: number;
}

const FLOORS: Readonly<Record<ContrastMode, ContrastFloors>> = {
	normal: { text: 4.5, ui: 3, hairline: 3 },
	high: { text: 7, ui: 4.5, hairline: 4.5 },
};

export function contrastFloors(mode: ContrastMode = "normal"): ContrastFloors {
	return FLOORS[mode];
}

export interface ContrastSolution {
	readonly rgb: Rgb;
	readonly target: number;
	readonly achieved: number;
	readonly met: boolean;
}

export interface ProjectedColor {
	readonly rgb: Rgb;
	readonly xterm: number;
}

const HAIRLINES = new Set<PaletteColor>(["border", "divider"]);
/** PanTerm #86 status states that paint a 0.75-alpha attention ring over paper (Working has no ring). */
const STATUS_RING_COLORS = new Set<PaletteColor>(["warning", "orangeFocal", "error"]);
const STATUS_RING_ALPHA = 0.75;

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

function buildRules(floors: ContrastFloors): ReadonlyMap<PaletteColor, ContrastRule> {
	const roles = Object.keys(TEXT_ROLES) as SemanticRole[];
	const rules = new Map<PaletteColor, ContrastRule>();
	const raise = (color: PaletteColor, level: number): void => {
		if (level > (rules.get(color)?.level ?? 0)) rules.set(color, { level, surfaces: READING_SURFACES });
	};
	for (const role of roles) {
		raise(resolveRole(role).color, floors.text);
		raise(resolveRole(role, YOLO_CONTEXT).color, floors.text);
	}
	for (const [role, color] of Object.entries(STRUCTURAL_ROLES) as [string, PaletteColor][]) {
		if (isSurface(color) || color === "onAccent") continue;
		raise(color, STRUCTURAL_TEXT.has(role) ? floors.text : HAIRLINES.has(color) ? floors.hairline : floors.ui);
	}
	// The one inverse pair: onSelection text sits on the selection badge.
	rules.set("onAccent", { level: floors.text, surfaces: ["cyanFocal"] });
	return rules;
}

const RULES: Readonly<Record<ContrastMode, ReadonlyMap<PaletteColor, ContrastRule>>> = {
	normal: buildRules(FLOORS.normal),
	high: buildRules(FLOORS.high),
};

const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];

/** Linear sRGB channel interpolation rounded to 8-bit bytes. */
export function mixRgb(from: Rgb, to: Rgb, amount: number): Rgb {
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

/**
 * Tints retreat along their RGB mix; foregrounds move in OKLCH toward the stronger endpoint.
 * Reports both the requested `target` and the honestly `achieved` ratio so callers never claim
 * a floor (e.g. 7:1 on middle gray `#808080`) that no sRGB color can reach.
 */
export function solveContrast(
	color: Rgb,
	grounds: readonly number[],
	level: number,
	tintGround?: Rgb,
): ContrastSolution {
	const initial = worstContrast(relativeLuminance(color), grounds);
	if (initial >= level) {
		return { rgb: color, target: level, achieved: initial, met: true };
	}
	const end = tintGround ?? strongerInk(grounds);
	const endAchieved = worstContrast(relativeLuminance(end), grounds);
	if (endAchieved < level) {
		return endAchieved >= initial
			? { rgb: end, target: level, achieved: endAchieved, met: false }
			: { rgb: color, target: level, achieved: initial, met: false };
	}
	const at = tintGround ? (t: number) => mixRgb(color, end, t) : oklchLightnessRamp(color, end === WHITE ? 1 : 0);
	const steps = tintGround ? 10 : 14;
	let low = 0;
	let high = 1;
	let best = end;
	let bestAchieved = endAchieved;
	for (let step = 0; step < steps; step += 1) {
		const middle = (low + high) / 2;
		const trial = at(middle);
		const trialAchieved = worstContrast(relativeLuminance(trial), grounds);
		if (trialAchieved >= level) {
			high = middle;
			best = trial;
			bestAchieved = trialAchieved;
		} else {
			low = middle;
		}
	}
	return { rgb: best, target: level, achieved: bestAchieved, met: bestAchieved >= level };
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

/** Lift a status ring color in OKLCH lightness until its 0.75-alpha sRGB composite over paper clears `level`. */
function solveStatusRingContrast(color: Rgb, background: Rgb, bgLum: number, end: Rgb, level: number): Rgb {
	const initial = contrastRatio(relativeLuminance(mixRgb(background, color, STATUS_RING_ALPHA)), bgLum);
	if (initial >= level) return color;
	const endAchieved = contrastRatio(relativeLuminance(mixRgb(background, end, STATUS_RING_ALPHA)), bgLum);
	if (endAchieved < level) {
		return endAchieved >= initial ? end : color;
	}
	const at = oklchLightnessRamp(color, end === WHITE ? 1 : 0);
	let low = 0;
	let high = 1;
	let best = end;
	for (let step = 0; step < 14; step += 1) {
		const middle = (low + high) / 2;
		const trial = at(middle);
		const trialAchieved = contrastRatio(relativeLuminance(mixRgb(background, trial, STATUS_RING_ALPHA)), bgLum);
		if (trialAchieved >= level) {
			high = middle;
			best = trial;
		} else {
			low = middle;
		}
	}
	return best;
}

/**
 * Re-solve a projected palette for the background the terminal reported (or a curated theme's ground).
 * Surfaces come first, tinted from that background so they sit on it rather than punching a fixed hole
 * in it; every foreground then lifts against them. Colors in `fixed` are a skin's own choice and stay
 * as declared.
 */
export function adaptPalette<Color extends ProjectedColor>(
	base: Readonly<Record<PaletteColor, Color>>,
	background: Rgb,
	scheme: ThemeBackground,
	fixed: ReadonlySet<PaletteColor> = new Set(),
	contrast: ContrastMode = "normal",
): Record<PaletteColor, ProjectedColor> {
	const floors = FLOORS[contrast];
	const rules = RULES[contrast];
	const adapted = { ...base } as Record<PaletteColor, ProjectedColor>;
	const bgLum = relativeLuminance(background);
	const ringEnd = strongerInk([bgLum]);
	// Keep the stronger ink viable on every owned tint at the active text floor,
	// including its independently quantized indexed color.
	const readingInk = [relativeLuminance(ringEnd)];
	for (const [color, tint] of Object.entries(SURFACE_TINT) as [
		keyof typeof SURFACE_TINT,
		(typeof SURFACE_TINT)[keyof typeof SURFACE_TINT],
	][]) {
		if (fixed.has(color)) continue;
		const target = mixRgb(background, base[tint.tint].rgb, tint[scheme]);
		adapted[color] = {
			rgb: solveContrast(target, readingInk, floors.text, background).rgb,
			xterm: xtermForContrast(target, readingInk, floors.text),
		};
	}
	for (const color of Object.keys(TERMINAL_PALETTE) as PaletteColor[]) {
		const rule = rules.get(color);
		if (rule === undefined || fixed.has(color)) continue;
		const painted = (read: (surface: ProjectedColor) => Rgb): number[] =>
			rule.surfaces.map((surface) => relativeLuminance(surface === "application" ? background : read(adapted[surface])));
		const solvedRgb = solveContrast(
			base[color].rgb,
			painted((surface) => surface.rgb),
			rule.level,
		).rgb;
		const rgb = STATUS_RING_COLORS.has(color)
			? solveStatusRingContrast(solvedRgb, background, bgLum, ringEnd, floors.ui)
			: solvedRgb;
		const xtermGrounds = painted((surface) => xtermRgb(surface.xterm));
		const xterm =
			rgb === solvedRgb && worstContrast(relativeLuminance(xtermRgb(base[color].xterm)), xtermGrounds) >= rule.level
				? base[color].xterm
				: xtermForContrast(rgb, xtermGrounds, rule.level);
		adapted[color] = { rgb, xterm };
	}
	return adapted;
}
