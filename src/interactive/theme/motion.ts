// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Theme-scoped OKLCH motion painters.
 *
 * Every SGR color emitted for motion lives here under `src/interactive/theme/`, reading its
 * endpoints dynamically from `roleRgb(theme, role)` so `adaptPalette` contrast solutions and
 * unknown-background host-ink fallbacks apply automatically. Static fallbacks return plain
 * semantic tokens whenever motion is disabled, color depth is 16/none/NO_COLOR, or the terminal
 * background is unknown.
 */

import type { Color } from "../../engine/tui.js";
import {
	colorToOklch,
	mixColors,
	oklchColor,
	rgbColor,
	stripTerminalSequences,
	styleText,
	visibleWidth,
} from "../../engine/tui.js";
import { continuousMotionAllowed, easePancode, tuiMotionAllowed } from "../motion.js";
import { GLYPH } from "./glyphs.js";
import { brandMark } from "./segments.js";
import type { PaintMods, PancodeTheme, PancodeToken } from "./tokens.js";
import { roleRgb } from "./tokens.js";

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
// Guard RTL / Arabic / Hebrew text so per-grapheme ANSI wraps never disrupt terminal bidi shaping.
const RTL_OR_ARABIC = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/u;

/** True when `theme` can paint 24-bit OKLCH motion ramps (truecolor + known terminal background). */
export function hasTruecolorMotionPalette(theme: PancodeTheme): boolean {
	return theme.truecolor && roleRgb(theme, "wordmark") !== null;
}

function roleColor(theme: PancodeTheme, role: PancodeToken): Color | null {
	if (!theme.truecolor) return null;
	const rgb = roleRgb(theme, role);
	return rgb === null ? null : rgbColor(rgb[0], rgb[1], rgb[2]);
}

function liftOklchLightnessFrom(lch: { l: number; c: number; h: number }, deltaL: number): Color {
	return oklchColor(Math.min(0.96, Math.max(0.05, lch.l + deltaL)), lch.c * 0.85, lch.h);
}

function mixOklabFrom(
	a: { l: number; c: number; h: number },
	b: { l: number; c: number; h: number },
	t: number,
): Color {
	const clamped = Math.max(0, Math.min(1, t));
	const aRad = (a.h * Math.PI) / 180;
	const bRad = (b.h * Math.PI) / 180;
	const ma = a.c * Math.cos(aRad) * (1 - clamped) + b.c * Math.cos(bRad) * clamped;
	const mb = a.c * Math.sin(aRad) * (1 - clamped) + b.c * Math.sin(bRad) * clamped;
	return oklchColor(a.l + (b.l - a.l) * clamped, Math.hypot(ma, mb), (Math.atan2(mb, ma) * 180) / Math.PI);
}

interface CachedBrandRamp {
	readonly oklch: ReadonlyArray<{ l: number; c: number; h: number }>;
	readonly prefixes: ReadonlyArray<string>;
	readonly deltaL: number;
}

const brandRampCache = new Map<string, CachedBrandRamp>();
const BRAND_RAMP_CACHE_MAX = 16;

function truecolorFgPrefix(color: Color): string {
	const styled = styleText("\0", { fg: color }, "truecolor");
	const nul = styled.indexOf("\0");
	return nul >= 0 ? styled.slice(0, nul) : "";
}

function getCachedBrandRamp(
	panRgb: readonly [number, number, number],
	codeRgb: readonly [number, number, number],
	steps: number,
): CachedBrandRamp {
	const key = `${panRgb[0]},${panRgb[1]},${panRgb[2]}|${codeRgb[0]},${codeRgb[1]},${codeRgb[2]}|${steps}`;
	const hit = brandRampCache.get(key);
	if (hit !== undefined) return hit;
	const pan = rgbColor(panRgb[0], panRgb[1], panRgb[2]);
	const code = rgbColor(codeRgb[0], codeRgb[1], codeRgb[2]);
	const panOklch = colorToOklch(pan);
	const denom = Math.max(1, steps - 1);
	const oklch: Array<{ l: number; c: number; h: number }> = [];
	const prefixes: string[] = [];
	for (let i = 0; i < steps; i += 1) {
		const color = mixColors(pan, code, i / denom, "oklch");
		oklch.push(colorToOklch(color));
		prefixes.push(truecolorFgPrefix(color));
	}
	const entry: CachedBrandRamp = {
		oklch,
		prefixes,
		deltaL: panOklch.l > 0.65 ? 0.16 : 0.2,
	};
	if (brandRampCache.size >= BRAND_RAMP_CACHE_MAX) {
		const oldest = brandRampCache.keys().next().value;
		if (oldest !== undefined) brandRampCache.delete(oldest);
	}
	brandRampCache.set(key, entry);
	return entry;
}

function cosineEase(t: number): number {
	return 0.5 * (1 - Math.cos(Math.PI * Math.max(0, Math.min(1, t))));
}

/**
 * Perceptual OKLab (Cartesian) interpolation between a neutral/base ink and a chromatic brand accent.
 * Avoids the yellow-green hue detour that polar OKLCH takes when leaving a warm-ivory neutral (`#d6d2c7`).
 */
function mixOklab(from: Color, to: Color, t: number): Color {
	const clamped = Math.max(0, Math.min(1, t));
	if (clamped <= 0) return from;
	if (clamped >= 1) return to;
	const a = colorToOklch(from);
	const b = colorToOklch(to);
	const aRad = (a.h * Math.PI) / 180;
	const bRad = (b.h * Math.PI) / 180;
	const ma = a.c * Math.cos(aRad) * (1 - clamped) + b.c * Math.cos(bRad) * clamped;
	const mb = a.c * Math.sin(aRad) * (1 - clamped) + b.c * Math.sin(bRad) * clamped;
	return oklchColor(a.l + (b.l - a.l) * clamped, Math.hypot(ma, mb), (Math.atan2(mb, ma) * 180) / Math.PI);
}

/**
 * Four-state animated PanCode activity mark on the mark's three facets, synchronized to the same `0..1` phase as
 * `paintBrandShimmer`:
 *   0. `· ·`  dots only (waking up in emerald)
 *   1. `·▼·`  dots + centre facet (rising through emerald to teal)
 *   2. `◥▼◤`  all three facets, the outer two swelling to emerald and azure around a teal centre
 *   3. ` ▼ `  centre facet only (releasing through azure back to base)
 *
 * Constant 3-cell width and constant font weight. Returns the static `brandMark` below truecolor, on an unknown
 * background, or whenever motion is off.
 */
export function activityMark(theme: PancodeTheme, phase: number): string {
	const [left = "", center = "", right = ""] = [...GLYPH.brand];
	const baseRgb = continuousMotionAllowed() ? roleRgb(theme, "fieldValue") : null;
	const pan = roleColor(theme, "wordmark");
	const code = roleColor(theme, "wordmarkCode");
	const badge = roleColor(theme, "selectionBadge");
	if (baseRgb === null || pan === null || code === null || badge === null) return brandMark(theme);
	const base = rgbColor(baseRgb[0], baseRgb[1], baseRgb[2]);
	const paint = (glyph: string, fg: Color): string => styleText(glyph, { fg }, "truecolor");
	const normalized = ((phase % 1) + 1) % 1;
	const state = Math.min(3, Math.floor(normalized * 4));
	const u = normalized * 4 - state;
	const t = cosineEase(u);
	if (state === 0) {
		const dot = paint(GLYPH.dot, mixOklab(base, pan, 0.35 + 0.65 * t));
		return `${dot} ${dot}`;
	}
	if (state === 1) {
		const edgeColor = mixColors(pan, code, 0.25 * t, "oklch");
		const dot = paint(GLYPH.dot, edgeColor);
		return `${dot}${paint(center, mixOklab(base, edgeColor, 0.35 + 0.65 * t))}${dot}`;
	}
	if (state === 2) {
		// Symmetric bell (0 at .50 and .75, 1 at .625) keeps the outer facets continuous across the state boundaries.
		const swell = 0.35 + 0.65 * 0.5 * (1 - Math.cos(2 * Math.PI * u));
		return (
			paint(left, mixOklab(base, pan, swell)) +
			paint(center, mixColors(badge, code, 0.25 + 0.35 * t, "oklch")) +
			paint(right, mixOklab(base, code, swell))
		);
	}
	const accent = mixColors(pan, code, 0.6 + 0.25 * t, "oklch");
	return ` ${paint(center, mixOklab(base, accent, 1 - 0.65 * t))} `;
}

/**
 * Three-facet cool PanCode brand-spectrum shimmer (Brand Emerald -> OKLCH Teal bridge -> Brand Azure)
 * sweeping at constant font weight across a short active status phrase.
 *
 * Strips any terminal sequences before grapheme segmentation so truncated inputs never leak raw
 * SGR fragments, and advances by cumulative cell width for uniform visual travel. Never toggles
 * bold per character and never adds warm amber to healthy working states.
 */
export function paintBrandShimmer(
	theme: PancodeTheme,
	text: string,
	phase: number,
	baseRole: PancodeToken = "fieldValue",
): string {
	const plain = stripTerminalSequences(text);
	if (plain.length === 0) return "";
	if (!tuiMotionAllowed() || !theme.truecolor || RTL_OR_ARABIC.test(plain)) return theme.fg(baseRole, plain);
	const base = roleColor(theme, baseRole);
	const pan = roleColor(theme, "wordmark");
	const code = roleColor(theme, "wordmarkCode");
	if (base === null || pan === null || code === null) return theme.fg(baseRole, plain);

	const graphemes = Array.from(GRAPHEME_SEGMENTER.segment(plain), ({ segment }) => ({
		segment,
		width: Math.max(0, visibleWidth(segment)),
	}));
	let totalCells = 0;
	for (const entry of graphemes) totalCells += entry.width;
	const halfBand = 7.5;
	const pad = 7.5;
	const normalized = ((phase % 1) + 1) % 1;
	const head = normalized * (totalCells + pad * 2) - pad;
	let cursor = 0;
	let out = "";
	for (const { segment, width } of graphemes) {
		const center = cursor + width * 0.5;
		cursor += width;
		const distance = Math.abs(center - head);
		if (distance > halfBand) {
			out += styleText(segment, { fg: base }, "truecolor");
			continue;
		}
		const envelope = 0.5 * (1 + Math.cos((Math.PI * distance) / halfBand));
		const spectrumPos = (head - center + halfBand) / (halfBand * 2);
		const accent = mixColors(pan, code, spectrumPos, "oklch");
		const mixed = mixOklab(base, accent, envelope);
		out += styleText(segment, { fg: mixed }, "truecolor");
	}
	return out;
}

/**
 * One-shot perceptual OKLab transition between two semantic roles using PanCode's easing curve.
 * Settles identically to `theme.style(toRole, text, mods)` once `progress >= 1` or when static.
 */
export function paintRoleTransition(
	theme: PancodeTheme,
	text: string,
	fromRole: PancodeToken,
	toRole: PancodeToken,
	progress: number,
	mods: Omit<PaintMods, "fg"> = {},
): string {
	if (text.length === 0) return "";
	const clamped = Math.max(0, Math.min(1, progress));
	if (!tuiMotionAllowed() || !theme.truecolor || clamped >= 1 || fromRole === toRole) {
		return theme.style(toRole, text, mods);
	}
	const from = roleColor(theme, fromRole);
	const to = roleColor(theme, toRole);
	if (from === null || to === null) return theme.style(toRole, text, mods);
	if (clamped <= 0) return theme.style(fromRole, text, mods);
	const mixed = mixOklab(from, to, easePancode(clamped));
	return styleText(
		text,
		{
			fg: mixed,
			...(mods.bold === true ? { bold: true } : {}),
			...(mods.italic === true ? { italic: true } : {}),
			...(mods.underline === true ? { underline: true } : {}),
			...(mods.dim === true ? { dim: true } : {}),
			...(mods.inverse === true ? { inverse: true } : {}),
		},
		"truecolor",
	);
}

export interface RailSweepOptions {
	fromRole: PancodeToken;
	toRole: PancodeToken;
	/** 0..1 progress of the one-shot OKLCH tone crossfade between `fromRole` and `toRole`. */
	toneProgress: number;
	/** 0..1 position of a single arrival light pass across `totalWidth`, or `null` when idle. */
	sweepPhase: number | null;
	glyph?: string;
	bold?: boolean;
}

/**
 * Paint a segment of a structural rail with a one-shot OKLCH tone transition and optional
 * single-pass Emerald -> Teal -> Azure arrival sweep. Never loops; falls back cleanly to static
 * role paint outside truecolor or when reduced motion is active.
 */
export function paintRailSweep(
	theme: PancodeTheme,
	columns: number,
	offset: number,
	totalWidth: number,
	options: RailSweepOptions,
): string {
	const count = Math.max(0, Math.floor(columns));
	if (count === 0) return "";
	const glyph = options.glyph ?? GLYPH.laneRule;
	const bold = options.bold ?? true;
	const toneT = Math.max(0, Math.min(1, options.toneProgress));
	const sweep = options.sweepPhase;
	if (!tuiMotionAllowed() || !theme.truecolor) {
		return theme.style(options.toRole, glyph.repeat(count), { bold });
	}
	const from = roleColor(theme, options.fromRole);
	const to = roleColor(theme, options.toRole);
	if (from === null || to === null) return theme.style(options.toRole, glyph.repeat(count), { bold });
	if (sweep === null && (toneT <= 0 || toneT >= 1 || options.fromRole === options.toRole)) {
		return theme.style(toneT <= 0 ? options.fromRole : options.toRole, glyph.repeat(count), { bold });
	}
	const pan = roleColor(theme, "wordmark");
	const code = roleColor(theme, "wordmarkCode");
	const base = toneT <= 0 ? from : toneT >= 1 ? to : mixOklab(from, to, easePancode(toneT));
	if (sweep === null || pan === null || code === null) {
		return styleText(glyph.repeat(count), { fg: base, ...(bold ? { bold: true } : {}) }, "truecolor");
	}
	const band = 9;
	const span = Math.max(1, totalWidth);
	const head = Math.max(0, Math.min(1, sweep)) * (span + band * 2) - band;
	let out = "";
	for (let index = 0; index < count; index += 1) {
		const column = offset + index;
		const distance = Math.abs(column - head);
		if (distance > band) {
			out += styleText(glyph, { fg: base, ...(bold ? { bold: true } : {}) }, "truecolor");
			continue;
		}
		const envelope = 0.5 * (1 + Math.cos((Math.PI * distance) / band));
		const local = (head - column + band) / (band * 2);
		const wave = mixColors(pan, code, local, "oklch");
		out += styleText(glyph, { fg: mixOklab(base, wave, envelope), ...(bold ? { bold: true } : {}) }, "truecolor");
	}
	return out;
}

/**
 * One-shot cold-boot diagonal OKLCH lightness sheen across the block PAN/CODE wordmark,
 * with a subtle warm ∀-bar glint on the inverted-A crossbar of PAN. Returns `null` when static
 * (reduced motion, non-truecolor, unknown ground, or `progress` outside `(0, 1)`), signalling
 * the caller to paint the exact static wordmark ramp.
 */
export function paintWelcomeSweep(
	theme: PancodeTheme,
	lines: readonly string[],
	progress: number,
	horizontal = false,
): string[] | null {
	if (!tuiMotionAllowed() || !theme.truecolor || progress <= 0 || progress >= 1) return null;
	const panRgb = roleRgb(theme, "wordmark");
	const codeRgb = roleRgb(theme, "wordmarkCode");
	if (panRgb === null || codeRgb === null) return null;
	const spark = roleColor(theme, "warning");
	const sparkOklch = spark === null ? null : colorToOklch(spark);
	const eased = easePancode(progress);
	const maxCols = lines.reduce((max, line) => Math.max(max, [...line].length), 0);
	const diagMax = maxCols + lines.length * 1.6;
	const head = eased * (diagMax + 12) - 6;
	const verticalRamp = horizontal ? null : getCachedBrandRamp(panRgb, codeRgb, Math.max(1, lines.length));

	return lines.map((line, rowIdx) => {
		if (line.trim() === "") return line;
		const chars = [...line];
		const ramp = verticalRamp ?? getCachedBrandRamp(panRgb, codeRgb, Math.max(1, chars.length));
		const deltaL = ramp.deltaL;
		let out = "";
		let runPrefix = "";
		let runText = "";
		const flushRun = (): void => {
			if (runText.length === 0) return;
			out += `${runPrefix}${runText}\x1b[39m`;
			runPrefix = "";
			runText = "";
		};
		for (let col = 0; col < chars.length; col += 1) {
			const glyph = chars[col] as string;
			if (glyph === " ") {
				flushRun();
				out += " ";
				continue;
			}
			const rampIdx = horizontal ? col : rowIdx;
			const distance = Math.abs(col + rowIdx * 1.6 - head);
			let prefix: string;
			if (distance > 6) {
				prefix = ramp.prefixes[rampIdx] as string;
			} else {
				const envelope = 0.5 * (1 + Math.cos((Math.PI * distance) / 6));
				const baseLch = ramp.oklch[rampIdx] as { l: number; c: number; h: number };
				const isForAllBar = !horizontal && rowIdx === 1 && col >= 6 && col <= Math.min(14, Math.floor(chars.length * 0.65));
				const lit =
					isForAllBar && sparkOklch !== null
						? mixOklabFrom(baseLch, sparkOklch, envelope * 0.7)
						: liftOklchLightnessFrom(baseLch, envelope * deltaL);
				prefix = truecolorFgPrefix(lit);
			}
			if (prefix === runPrefix) {
				runText += glyph;
			} else {
				flushRun();
				runPrefix = prefix;
				runText = glyph;
			}
		}
		flushRun();
		return out;
	});
}

/**
 * Static OKLCH brand ramp (Brand Emerald -> Teal bridge -> Brand Azure) for the block PAN/CODE
 * wordmark so settling from `paintWelcomeSweep` at `progress >= 1` has zero color jump.
 */
export function paintBrandRamp(theme: PancodeTheme, text: string, position: number): string {
	const pan = roleColor(theme, "wordmark");
	const code = roleColor(theme, "wordmarkCode");
	if (pan === null || code === null) return theme.fg(position < 0.5 ? "wordmark" : "wordmarkCode", text);
	return styleText(text, { fg: mixColors(pan, code, Math.max(0, Math.min(1, position)), "oklch") }, "truecolor");
}

/** Paint a single horizontal wordmark row using the cached OKLCH brand ramp, coalescing identical adjacent colors. */
export function paintHorizontalBrandRampRow(theme: PancodeTheme, line: string): string {
	const panRgb = theme.truecolor ? roleRgb(theme, "wordmark") : null;
	const codeRgb = theme.truecolor ? roleRgb(theme, "wordmarkCode") : null;
	if (panRgb === null || codeRgb === null) return line;
	const chars = [...line];
	const ramp = getCachedBrandRamp(panRgb, codeRgb, Math.max(1, chars.length));
	let out = "";
	let runPrefix = "";
	let runText = "";
	const flushRun = (): void => {
		if (runText.length === 0) return;
		out += `${runPrefix}${runText}\x1b[39m`;
		runPrefix = "";
		runText = "";
	};
	for (let col = 0; col < chars.length; col += 1) {
		const glyph = chars[col] as string;
		if (glyph === " ") {
			flushRun();
			out += " ";
			continue;
		}
		const prefix = ramp.prefixes[col] as string;
		if (prefix === runPrefix) {
			runText += glyph;
		} else {
			flushRun();
			runPrefix = prefix;
			runText = glyph;
		}
	}
	flushRun();
	return out;
}

/** Full-width horizontal rule painted across PanCode's OKLCH Brand Emerald -> Teal -> Brand Azure spectrum. */
export function paintSpectrumRule(theme: PancodeTheme, width: number, glyph = GLYPH.rule): string {
	const count = Math.max(0, Math.floor(width));
	if (count === 0) return "";
	if (!theme.truecolor) return theme.fg("wordmark", glyph.repeat(count));
	const pan = roleColor(theme, "wordmark");
	const code = roleColor(theme, "wordmarkCode");
	if (pan === null || code === null) return theme.fg("wordmark", glyph.repeat(count));
	let out = "";
	for (let index = 0; index < count; index += 1) {
		out += styleText(glyph, { fg: mixColors(pan, code, index / Math.max(1, count - 1), "oklch") }, "truecolor");
	}
	return out;
}

/** One cell of the vertical OKLCH Brand Emerald -> Teal -> Brand Azure left stripe. */
export function paintVerticalSpectrumBar(
	theme: PancodeTheme,
	rowIndex: number,
	totalRows: number,
	glyph = GLYPH.stripeBar,
): string {
	const pos = totalRows <= 1 ? 0 : rowIndex / (totalRows - 1);
	if (!theme.truecolor) return theme.fg(pos < 0.5 ? "wordmark" : "wordmarkCode", glyph);
	const pan = roleColor(theme, "wordmark");
	const code = roleColor(theme, "wordmarkCode");
	if (pan === null || code === null) return theme.fg(pos < 0.5 ? "wordmark" : "wordmarkCode", glyph);
	return styleText(glyph, { fg: mixColors(pan, code, pos, "oklch") }, "truecolor");
}
